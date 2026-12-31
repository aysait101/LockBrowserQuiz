import { DurableObject } from "cloudflare:workers";
import { code, token, hash, guard, Fail } from "./util.js";

const REASONS = { fullscreen: "Left full screen", tab: "Switched tab or minimised", window: "Switched to another window" };
const PING_CHECK = 30_000, STALE = 65_000;
const EVENT_COLUMNS = "SELECT e.id,e.at,e.type,e.detail,e.actor,s.name FROM events e LEFT JOIN students s ON s.id=e.student";

// One Room per quiz. It keeps the rules, the log and the live connections, and sleeps between events.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.dirty = new Set(); this.metaDirty = false; this.timer = null;
    // Answered by Cloudflare without waking the Room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  one(q, ...a) { return this.sql.exec(q, ...a).toArray()[0]; }
  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  run(q, ...a) { return this.sql.exec(q, ...a).rowsWritten; }
  get quiz() { // made-up room addresses have no tables, and nothing is stored for them
    this.exists ??= !!this.one("SELECT 1 FROM sqlite_master WHERE name='quiz'");
    const q = this.exists && (this.q ??= this.one("SELECT * FROM quiz"));
    if (!q) throw new Fail(404, "Quiz not found.");
    return q;
  }
  setQuiz(column, value) { this.run(`UPDATE quiz SET ${column}=?`, value); this.q = null; this.metaDirty = true; }
  student(id) { return this.one("SELECT * FROM students WHERE id=?", id); }
  log(student, type, detail = "", actor = "") { this.run("INSERT INTO events(student,at,type,detail,actor) VALUES(?,?,?,?,?)", student, Date.now(), type, detail, actor); }
  access(email, ownerOnly) {
    const q = this.quiz;
    if (q.owner === email) return q;
    if (!this.one("SELECT 1 FROM proctors WHERE email=?", email)) throw new Fail(404, "Room not found.");
    if (ownerOnly) throw new Fail(403, "Only the teacher who made this quiz can do that.");
    return q;
  }

  // ---------- Called by the Worker ----------
  create(q, names, simple) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`CREATE TABLE quiz(id TEXT, owner TEXT, title TEXT, form TEXT, entry TEXT, max_exits INTEGER, sections INTEGER, code TEXT, status TEXT, link_open INTEGER);
        CREATE TABLE proctors(email TEXT PRIMARY KEY);
        CREATE TABLE students(id INTEGER PRIMARY KEY, name TEXT, exam_code TEXT, status TEXT DEFAULT 'absent', exits INTEGER DEFAULT 0, lim INTEGER DEFAULT 0, basic INTEGER DEFAULT 0, inside INTEGER DEFAULT 0, away_since INTEGER, page TEXT, device TEXT);
        CREATE TABLE events(id INTEGER PRIMARY KEY, student INTEGER, at INTEGER, type TEXT, detail TEXT, actor TEXT);`);
      this.run("INSERT INTO quiz VALUES(?,?,?,?,?,?,?,?,'waiting',1)", q.id, q.owner, q.title, q.form, q.entry, q.max, q.sections, q.code);
      const codes = new Set(); while (codes.size < names.length) codes.add(code(8));
      [...codes].forEach((c, i) => this.run("INSERT INTO students(name,exam_code) VALUES(?,?)", names[i], c));
      this.log(null, "created", "", q.owner);
    });
    this.exists = true;
    this.ctx.storage.kv.put("auto", !!simple);
  }
  get auto() { return !!this.ctx.storage.kv.get("auto"); }
  setAuto(on) {
    try { this.quiz; } catch { return; }
    if (this.auto === !!on) return;
    this.ctx.storage.kv.put("auto", !!on);
    for (const s of this.online()) this.tell(s);
  }
  canOpen(email) { return guard(() => { this.access(email); return true; }); }
  addProctor(email) {
    return guard(() => { if (this.quiz.owner !== email && this.run("INSERT OR IGNORE INTO proctors VALUES(?)", email)) { this.log(null, "proctor joined", "", email); this.refresh(); } return true; });
  }
  async studentPage(device) {
    const d = device && await hash(device);
    return guard(() => {
      const q = this.quiz, me = d ? this.one("SELECT id,name FROM students WHERE device=?", d) : null;
      return { title: q.title, status: q.status, linkOpen: !!q.link_open, me: me || null, students: me || !q.link_open ? [] : this.all("SELECT id,name,device IS NOT NULL taken FROM students ORDER BY id") };
    });
  }
  async claim(id, device) {
    const t = token(24), d = await hash(t), old = device && await hash(device);
    return guard(() => {
      const q = this.quiz;
      if (old && this.one("SELECT 1 FROM students WHERE device=?", old)) throw new Fail(400, "You already picked a name.");
      if (q.status === "ended") throw new Fail(400, "This quiz has ended.");
      if (!q.link_open) throw new Fail(403, "This link is closed. Ask your teacher to open it.");
      if (!this.run("UPDATE students SET device=?, status=CASE status WHEN 'absent' THEN 'ready' ELSE status END WHERE id=? AND device IS NULL", d, Number(id) || 0))
        throw new Fail(409, "That name is already in use. Ask your proctor for help.");
      this.log(Number(id), "joined"); this.refresh(Number(id));
      return t;
    });
  }
  act(email, b) {
    return guard(() => {
      const q = this.access(email, ["end", "link", "max"].includes(b.action));
      const toAll = () => { for (const s of this.online()) this.tell(s); this.metaDirty = true; this.refresh(); };
      if (b.action === "start" && q.status !== "open") {
        this.log(null, q.status === "ended" ? "reopened" : "opened", "", email);
        this.setQuiz("status", "open"); this.watchPings(); toAll(); return { status: "open", form: q.form, entry: q.entry };
      }
      if (b.action === "end" && q.status === "open") {
        this.setQuiz("status", "ended"); this.run("UPDATE students SET inside=0 WHERE inside=1");
        this.log(null, "ended", "", email); for (const s of this.all("SELECT id FROM students")) this.dirty.add(s.id);
        toAll(); return { status: "ended" };
      }
      if (b.action === "link") { this.setQuiz("link_open", b.open ? 1 : 0); this.log(null, b.open ? "link opened" : "link closed", "", email); this.refresh(); return {}; }
      if (b.action === "max") {
        const max = Math.min(20, Math.max(1, Math.round(Number(b.max)) || 2));
        this.setQuiz("max_exits", max); this.log(null, "attempts changed", `Locks on exit ${max}`, email); toAll(); return {};
      }
      const s = this.student(Number(b.student) || 0), no = () => new Fail(400, "That can't be done right now.");
      if (!s) throw no();
      if (b.action === "unlock" && s.status === "locked") {
        // Only the teacher who made the quiz can give more than one new attempt.
        const extra = q.owner === email ? Math.min(10, Math.max(1, Math.round(Number(b.extra)) || 1)) : 1;
        this.run("UPDATE students SET status='working', inside=0, lim=? WHERE id=?", s.exits + extra, s.id);
        this.log(s.id, "unlocked", `${String(b.reason || "").slice(0, 100)}, ${extra} more ${extra === 1 ? "attempt" : "attempts"}`, email);
      } else if (b.action === "lock" && s.status === "working") {
        this.run("UPDATE students SET status='locked', inside=0, away_since=? WHERE id=?", Date.now(), s.id);
        this.log(s.id, "locked", "By proctor", email);
      } else if (b.action === "reopen" && s.status === "finished") {
        this.run("UPDATE students SET status='working', inside=0 WHERE id=?", s.id);
        this.log(s.id, "reopened", "", email);
      } else if (b.action === "device" && s.device) { // lets a student move to another computer
        this.run("UPDATE students SET device=NULL, page=NULL, inside=0, status=CASE status WHEN 'ready' THEN 'absent' ELSE status END WHERE id=?", s.id);
        this.log(s.id, "device reset", "", email);
        this.drop(s.id, 4002, "Device reset");
      } else throw no();
      this.tell(s.id); this.refresh(s.id); return {};
    });
  }
  check(email, text) {
    return guard(() => {
      this.access(email, true);
      const list = String(text || "").split(/\r?\n/).map((c) => c.trim().toUpperCase());
      while (list.length && !list.at(-1)) list.pop();
      if (/EXAM ?CODE/.test(list[0] || "")) list.shift();
      const students = this.all("SELECT name,exam_code,status FROM students ORDER BY id"), by = new Map(students.map((s) => [s.exam_code, s])), count = new Map(), issues = [];
      list.forEach((c, i) => {
        if (!c) issues.push(`Response ${i + 1}: the exam code is empty.`);
        else if (!by.has(c)) issues.push(`Response ${i + 1}: "${c.slice(0, 30)}" is not a code from this quiz.`);
        else count.set(c, (count.get(c) || 0) + 1);
      });
      for (const s of students) {
        const n = count.get(s.exam_code) || 0;
        if (n > 1) issues.push(`${s.name}: ${n} responses use this student's code.`);
        if (n && s.status !== "finished") issues.push(`${s.name}: sent a response but did not finish in the lock screen.`);
        if (!n && s.status === "finished") issues.push(`${s.name}: marked finished, but no response has their code.`);
      }
      return { checked: list.length, issues };
    });
  }
  csv(email) {
    return guard(() => {
      this.access(email);
      const time = new Intl.DateTimeFormat("sv-SE", { timeZone: this.env.TIME_ZONE || "Asia/Riyadh", dateStyle: "short", timeStyle: "medium" });
      const cell = (v) => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
      const rows = this.all("SELECT e.*, s.name, s.exam_code FROM events e LEFT JOIN students s ON s.id=e.student ORDER BY e.id");
      return "\ufeff" + [["Time", "Student", "Exam code", "Event", "Details", "Teacher"], ...rows.map((r) => [time.format(r.at), r.name, r.exam_code, r.type, r.detail, r.actor])].map((r) => r.map(cell).join(",")).join("\r\n");
    });
  }
  async destroy(email) {
    const r = guard(() => { this.access(email, true); return true; });
    if (r.error) return r;
    for (const ws of this.ctx.getWebSockets()) ws.close(4002, "Deleted");
    await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();
    this.exists = false; this.q = null;
    return r;
  }

  // ---------- Live connections ----------
  async fetch(request) { // only the Worker can call this, after checking the login or student cookie
    const user = request.headers.get("x-user"), device = request.headers.get("x-device");
    let tag, info;
    const d = device && await hash(device);
    const r = guard(() => {
      if (user) { info = { user: JSON.parse(decodeURIComponent(user)), origin: new URL(request.url).origin }; this.access(info.user.email); tag = "room"; return; }
      this.quiz;
      const s = d && this.one("SELECT id FROM students WHERE device=?", d);
      if (!s) throw new Fail(403, "Forbidden");
      info = { student: s.id, hello: false }; tag = "s" + s.id;
    });
    if (r.error) return new Response(r.error, { status: r.status });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ ...info, since: Date.now() });
    if (user) { this.send(server, this.fullView(info)); this.metaDirty = true; this.refresh(); }
    return new Response(null, { status: 101, webSocket: client });
  }
  // The one connection that counts for a student: said hello and was not replaced.
  socket(id) { return this.ctx.getWebSockets("s" + id).find((w) => w.readyState === 1 && w.deserializeAttachment()?.hello); }
  online() { return new Set(this.ctx.getWebSockets().map((w) => w.readyState === 1 && w.deserializeAttachment()).filter((a) => a?.hello).map((a) => a.student)); }
  watchers() { return this.ctx.getWebSockets("room").filter((w) => w.readyState === 1); }
  send(ws, data) { try { ws?.send(typeof data === "string" ? data : JSON.stringify(data)); } catch {} }
  retire(ws, why, text) { ws.serializeAttachment({ ...ws.deserializeAttachment(), hello: false, gone: true }); try { ws.close(why, text); } catch {} }
  drop(id, why, text) { for (const w of this.ctx.getWebSockets("s" + id)) this.retire(w, why, text); }

  webSocketMessage(ws, raw) {
    const a = ws.deserializeAttachment();
    if (!a?.student || a.gone || typeof raw !== "string" || raw.length > 2048) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const id = a.student, s = this.student(id), q = this.quiz;
    if (!s) return;
    if (m.type === "hello") {
      const old = this.socket(id);
      if (old && old !== ws) this.retire(old, 4001, "Opened again");
      ws.serializeAttachment({ ...a, hello: true });
      const page = String(m.page || "").slice(0, 40);
      // A new page while the quiz was open means a refresh or a closed tab. Lost Wi-Fi keeps the same page.
      if (s.page && s.page !== page) this.countExit(s, q, "Refreshed or closed the page");
      else if (s.page && !old) this.log(id, "online");
      if (s.page !== page) this.run("UPDATE students SET page=? WHERE id=?", page, id);
      if (q.status === "open") this.watchPings();
    } else if (!a.hello) return;
    else if (m.type === "enter") this.enter(s, q, m.basic ? 1 : 0);
    else if (m.type === "exit") this.countExit(s, q, REASONS[m.reason] || REASONS.fullscreen);
    else if (m.type === "undo" && this.undoLeft(s)) {
      this.run("UPDATE students SET status='working', inside=0 WHERE id=?", id);
      this.log(id, "went back", "Student said the form was not submitted yet");
    } else if (m.type === "finish" && s.status === "working" && s.inside && (!m.auto || this.auto)) {
      this.run("UPDATE students SET status='finished', inside=0, away_since=? WHERE id=?", m.auto ? Date.now() : null, id);
      this.log(id, "finished", m.auto ? "Form page changed after Submit" : "Student said the form was submitted");
    }
    this.tell(id); this.refresh(id);
  }
  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const a = ws.deserializeAttachment();
    if (!a || a.gone || !this.exists && !this.one("SELECT 1 FROM sqlite_master WHERE name='quiz'")) return;
    ws.serializeAttachment({ ...a, hello: false, gone: true });
    if (!a.student) { this.metaDirty = true; return this.refresh(); }
    if (!a.hello) return;
    const s = this.student(a.student);
    if (s && s.status !== "finished" && this.quiz.status !== "ended") this.log(s.id, "offline");
    this.refresh(a.student);
  }
  // Browsers that vanish (dead battery, lost Wi-Fi) never say goodbye, so look for missing pings.
  watchPings() { this.ctx.storage.getAlarm().then((t) => t ?? this.ctx.storage.setAlarm(Date.now() + PING_CHECK)); }
  alarm() {
    let q; try { q = this.quiz; } catch { return; }
    let left = 0;
    for (const w of this.ctx.getWebSockets()) {
      const a = w.deserializeAttachment();
      if (!a?.hello) continue;
      const last = Math.max(a.since, this.ctx.getWebSocketAutoResponseTimestamp(w)?.getTime() || 0);
      if (Date.now() - last > STALE) { this.gone(w); try { w.close(4000, "No reply"); } catch {} } else left++;
    }
    if (left && q.status === "open") return this.ctx.storage.setAlarm(Date.now() + PING_CHECK);
  }

  // ---------- Exam rules ----------
  undoLeft(s) { return s.status === "finished" && s.away_since ? Math.max(0, s.away_since + 30_000 - Date.now()) : 0; }
  limit(s, q) { return Math.max(q.max_exits, s.lim); }
  countExit(s, q, reason) {
    if (!s.inside || s.status !== "working" || q.status !== "open") return;
    const exits = s.exits + 1, max = this.limit(s, q), locked = exits >= max;
    this.run("UPDATE students SET exits=?, inside=0, away_since=?, status=? WHERE id=?", exits, Date.now(), locked ? "locked" : "working", s.id);
    this.log(s.id, "left", `${reason} (${exits} of ${max})`);
    if (locked) this.log(s.id, "locked", "Too many exits");
  }
  enter(s, q, basic) {
    if (q.status !== "open" || !["ready", "working"].includes(s.status) || s.inside) return;
    if (s.status === "ready") this.log(s.id, "started");
    else this.log(s.id, "returned", s.away_since ? `Away ${Math.round((Date.now() - s.away_since) / 1000)} s` : "");
    this.run("UPDATE students SET status='working', inside=1, away_since=NULL, basic=? WHERE id=?", basic, s.id);
  }

  // ---------- What each screen sees ----------
  tell(id) {
    const ws = this.socket(id); if (!ws) return;
    const s = this.student(id), q = this.quiz;
    const v = { type: "state", quiz: q.status, status: s.status, exits: s.exits, max: this.limit(s, q), inside: !!s.inside, auto: this.auto, undo: this.undoLeft(s) };
    // The form address is only sent once the student is in full screen.
    if (s.inside && s.status === "working" && q.status === "open") v.form = `${q.form}?embedded=true${q.entry ? `&usp=pp_url&${q.entry}=${s.exam_code}` : ""}`;
    this.send(ws, v);
  }
  meta() {
    const q = this.quiz;
    return { title: q.title, code: q.code, status: q.status, max: q.max_exits, linkOpen: !!q.link_open, codes: !!q.entry, proctors: [...new Set(this.watchers().map((w) => w.deserializeAttachment().user.name))] };
  }
  row(s, online) { return { id: s.id, name: s.name, status: s.status, exits: s.exits, basic: s.basic, inside: s.inside, examCode: s.exam_code, online: online.has(s.id) }; }
  fullView(info) {
    const on = this.online(), q = this.quiz, events = this.all(`${EVENT_COLUMNS} ORDER BY e.id DESC LIMIT 100`);
    return { type: "room", ...this.meta(), link: `${info.origin}/s/${q.id}`, owner: q.owner === info.user.email, students: this.all("SELECT * FROM students ORDER BY id").map((s) => this.row(s, on)), events };
  }
  // Send only what changed, and group bursts such as a whole class starting together.
  refresh(id) {
    if (id) this.dirty.add(id);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const list = this.watchers(), ids = [...this.dirty], meta = this.metaDirty;
      this.dirty.clear(); this.metaDirty = false;
      if (!list.length || !this.exists) return;
      const on = this.online();
      const u = { type: "update", students: ids.map((i) => this.student(i)).filter(Boolean).map((s) => this.row(s, on)), events: this.all(`${EVENT_COLUMNS} WHERE e.id>? ORDER BY e.id DESC LIMIT 100`, this.sentTo ?? this.recent()) };
      if (u.events[0]) this.sentTo = u.events[0].id;
      if (meta) Object.assign(u, this.meta());
      const text = JSON.stringify(u);
      for (const w of list) this.send(w, text);
    }, 150);
  }
  // After waking from sleep, resend the newest few events; the page ignores ones it already has.
  recent() { return (this.one("SELECT max(id) m FROM events").m || 0) - 20; }
}
