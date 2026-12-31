import { DurableObject } from "cloudflare:workers";
import { code, token, guard, Fail } from "./util.js";

// One small shared list: who owns which quiz, and which proctor code opens it.
// Live exam traffic never comes here; each quiz has its own Room.
export class Directory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS quizzes(id TEXT PRIMARY KEY, owner TEXT, title TEXT, code TEXT UNIQUE, status TEXT, students INTEGER, created INTEGER);
        CREATE INDEX IF NOT EXISTS by_owner ON quizzes(owner);
        CREATE TABLE IF NOT EXISTS proctors(email TEXT, quiz TEXT, PRIMARY KEY(email,quiz));
        CREATE TABLE IF NOT EXISTS tries(email TEXT, at INTEGER);
        CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);`);
    });
  }
  secret() { // signs login cookies; made once and never leaves Cloudflare
    this.sql.exec("INSERT OR IGNORE INTO settings VALUES('secret',?)", token(32));
    return this.sql.exec("SELECT v FROM settings WHERE k='secret'").one().v;
  }
  add(id, owner, title, students) {
    for (;;) {
      const c = code(6);
      if (this.sql.exec("INSERT OR IGNORE INTO quizzes VALUES(?,?,?,?,'waiting',?,?)", id, owner, title, c, students, Date.now()).rowsWritten) return c;
    }
  }
  list(email) {
    return this.sql.exec(`SELECT id,title,status,students,created,owner=?1 mine FROM quizzes
      WHERE owner=?1 OR id IN(SELECT quiz FROM proctors WHERE email=?1) ORDER BY created DESC`, email).toArray();
  }
  join(email, raw) {
    return guard(() => {
      this.sql.exec("DELETE FROM tries WHERE at<?", Date.now() - 600e3);
      if (this.sql.exec("SELECT count(*) n FROM tries WHERE email=?", email).one().n >= 10) throw new Fail(429, "Too many wrong codes. Wait 10 minutes.");
      const q = this.sql.exec("SELECT id,owner FROM quizzes WHERE code=?", raw).toArray()[0];
      if (!q) { this.sql.exec("INSERT INTO tries VALUES(?,?)", email, Date.now()); throw new Fail(404, "No room has that code. Check it and try again."); }
      if (q.owner !== email) this.sql.exec("INSERT OR IGNORE INTO proctors VALUES(?,?)", email, q.id);
      return q.id;
    });
  }
  status(id, status) { this.sql.exec("UPDATE quizzes SET status=? WHERE id=?", status, id); }
  remove(id) { this.sql.exec("DELETE FROM quizzes WHERE id=?", id); this.sql.exec("DELETE FROM proctors WHERE quiz=?", id); }
}
