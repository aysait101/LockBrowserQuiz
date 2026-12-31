import { $, h, api, keepAlive } from "./common.js";
const t = location.pathname.split("/").pop(), pageId = String(crypto.getRandomValues(new Uint32Array(2)));
const root = document.documentElement, touchApple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
// iPhones have no web full screen, and iPads leave it while typing. There we watch for leaving the page instead.
const basic = touchApple || !(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const full = () => basic || !!(document.fullscreenElement || document.webkitFullscreenElement);
let ws, state = null, away = false, queue = [], unfocused = 0, loads = 0, firstLoad = Infinity, undoTimer;

function cover(head, text, button, onclick, red = false) {
  $("cover").hidden = false; $("cover").className = "cover" + (red ? " red" : "");
  if ($("head").textContent !== head) $("head").textContent = head;
  $("text").textContent = text; $("go").hidden = !button; $("go").textContent = button || ""; $("go").onclick = onclick;
  $("form").style.visibility = "hidden"; $("exam").inert = true; // the form keeps its answers while covered
}
const send = (m) => (ws?.readyState === 1 ? ws.send(JSON.stringify(m)) : queue.push(m));

async function fullscreen() {
  $("err").textContent = "";
  if (!basic) try { await (root.requestFullscreen ? root.requestFullscreen() : root.webkitRequestFullscreen()); if (!full()) await new Promise((r) => setTimeout(r, 600)); if (!full()) throw 0; }
  catch { return ($("err").textContent = "Full screen did not open. Press the button again, or ask your proctor."); }
  away = false; unfocused = 0; send({ type: "enter", basic });
}
function draw() {
  const s = state;
  if (s.quiz === "ended") { leave(); return cover("The quiz has ended", "You can close this page."); }
  if (s.status === "finished" && s.undo > 0) {
    clearTimeout(undoTimer); undoTimer = setTimeout(() => { if (state?.status === "finished") { state.undo = 0; draw(); } }, s.undo);
    return cover("Your form was submitted", "Your proctor can see that you finished. If you have NOT submitted yet, go back now. This button disappears after 30 seconds.", "I haven't submitted, go back", () => { send({ type: "undo" }); fullscreen(); });
  }
  if (s.status === "finished") { leave(); return cover("You're finished", "Your proctor can see that you submitted. You can close this page."); }
  if (s.status === "locked") return cover("Your quiz is locked", "Raise your hand and wait for your proctor. Keep this page open so your answers are not lost.", null, null, true);
  if (s.quiz === "waiting") return cover("You're in", "Wait here. The quiz opens when your proctor starts it.");
  if (s.inside && full() && !away) {
    // Load the form once, so answers are never lost.
    if (s.form && !$("form").src) { $("form").src = s.form; $("form").hidden = false; }
    $("cover").hidden = true; $("form").style.visibility = ""; $("exam").inert = false; return;
  }
  if (s.status === "ready") return cover("Ready to start", `${basic ? "Stay on this page until you submit." : "The quiz opens in full screen. Don't press Esc."} Don't switch tabs or refresh. It locks on exit number ${s.max}.`, basic ? "Start the quiz" : "Start in full screen", fullscreen);
  const left = s.max - s.exits;
  cover("Go back to your quiz", s.exits ? `You left the quiz ${s.exits} ${s.exits === 1 ? "time" : "times"} and your proctor was told. ${left > 1 ? `It locks after ${left} more exits.` : "The next exit locks it."}` : "Continue when you are ready.", basic ? "Return to the quiz" : "Return to full screen", fullscreen);
}
const leave = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else if (document.webkitFullscreenElement) document.webkitExitFullscreen(); };

// We can't read Google's page. When the server has checked that the form opens without a sign-in and has one section,
// a page change means Submit. For any other form it could be a cookie or Next page, so ask.
$("form").addEventListener("load", () => {
  if (!$("form").src) return;
  if (++loads === 1) return void (firstLoad = Date.now());
  $("finish").classList.add("main");
  if (!state?.inside || state.status !== "working") return;
  if (state.auto && Date.now() - firstLoad > 5000) send({ type: "finish", auto: true }); else if (!$("sure").open) $("sure").showModal();
});

function exit(reason) {
  if (!state || away || !state.inside || state.status !== "working" || state.quiz !== "open") return;
  away = true; send({ type: "exit", reason });
  // Apply the rule here too, so losing Wi-Fi does not avoid the lock.
  state = { ...state, inside: false, exits: state.exits + 1 }; if (state.exits >= state.max) state.status = "locked";
  $("sure").close(); draw();
}
for (const e of ["fullscreenchange", "webkitfullscreenchange"]) document.addEventListener(e, () => { if (!full()) exit("fullscreen"); });
document.addEventListener("visibilitychange", () => { if (document.hidden) exit("tab"); });
// hasFocus() stays true while typing in the embedded form, and turns false in another window.
setInterval(() => { // The browser may ask about cookies when the form opens, which briefly takes the focus.
  unfocused = !basic && Date.now() - firstLoad > 60000 && state?.inside && !document.hasFocus() ? unfocused + 1 : 0; if (unfocused >= 3) exit("window"); }, 500);
addEventListener("beforeunload", (e) => { if (state && ["working", "locked"].includes(state.status) && state.quiz === "open") e.preventDefault(); });

function connect() {
  ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/student?id=${t}`); const sock = ws; keepAlive(ws);
  ws.onopen = () => { ws.send(JSON.stringify({ type: "hello", page: pageId })); for (const m of queue.splice(0)) ws.send(JSON.stringify(m)); $("net").textContent = ""; };
  ws.onmessage = (m) => { if (m.data === "pong") return; const s = JSON.parse(m.data); state = s; if (s.inside && !full()) { away = false; exit("fullscreen"); } else draw(); };
  ws.onclose = (e) => {
    if (ws !== sock || sock.done) return; sock.done = true;
    if (e.code === 4001) { state = null; leave(); return cover("Quiz opened in another tab", "Continue there and close this page."); }
    if (e.code === 4002) { state = null; leave(); return cover("This device was reset", "Refresh the page to pick your name again, or ask your proctor."); }
    $("net").textContent = "Connection lost. Keep working, reconnecting…"; setTimeout(connect, 2000);
  };
}
async function boot() {
  try {
    const q = await api("/api/s/" + t); document.title = q.title;
    if (q.me) { $("pick").hidden = true; $("name").textContent = q.me.name; cover("Connecting…", ""); return connect(); }
    if (q.status === "ended") return cover("The quiz has ended", "You can close this page.");
    if (!q.linkOpen) return cover("This link is closed", "Ask your teacher to open it, then try again.", "Try again", () => location.reload());
    $("who").replaceChildren(h("option", { value: "" }, "Choose your name"), ...q.students.map((s) => h("option", { value: s.id, disabled: !!s.taken }, s.name + (s.taken ? " (joined)" : ""))));
    $("pick").hidden = false;
    cover(q.title, "Pick your own name. You can't change it later.", "Join the quiz", async () => {
      $("err").textContent = "";
      if (!$("who").value) return ($("err").textContent = "Choose your name first.");
      try { await api(`/api/s/${t}/claim`, { student: $("who").value }); boot(); } catch (e) { const msg = e.message; await boot(); $("err").textContent = msg; }
    });
  } catch (e) { cover("This page can't open", e.message, "Try again", () => location.reload()); }
}
$("finish").onclick = () => $("sure").showModal(); $("no").onclick = () => $("sure").close();
$("yes").onclick = () => { $("sure").close(); send({ type: "finish" }); };
boot();
