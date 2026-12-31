import { $, h, api, copy, keepAlive } from "./common.js";
const id = location.pathname.split("/").pop();
let room, sound = false, audio, lastEvent = null;
const act = (action, student, more) => api(`/api/quizzes/${id}/action`, { action, student, ...more }).catch((e) => alert(e.message));
const LOUD = ["left", "locked", "offline"];

function status(s) {
  if (s.status === "locked") return ["Locked", "red"];
  if (s.status === "finished") return ["Finished", "green"];
  if (s.status === "absent") return ["Not joined", ""];
  if (!s.online) return ["Offline", "amber"];
  if (s.status === "ready") return ["Ready", ""];
  return s.inside ? ["Working", "green"] : ["Out of full screen", "amber"];
}
const urgent = (s) => s.status === "locked" || (room.status === "open" && s.status === "working" && (!s.online || !s.inside));

function row(s) {
  const [text, colour] = status(s);
  return h("div", { className: "row" },
    h("div", { className: "grow" }, h("div", {}, h("bdi", {}, s.name)), h("div", { className: "small soft" }, s.exits ? `${s.exits} ${s.exits === 1 ? "exit" : "exits"}` : "No exits", room.codes ? ` · code ${s.examCode}` : "", s.basic ? " · no full screen on this device" : "")),
    h("span", { className: "tag " + colour }, text),
    s.status === "locked" && h("button", { className: "main tiny", onclick: () => askWhy(s) }, "Unlock"),
    s.status === "working" && room.status === "open" && h("button", { className: "tiny", onclick: () => act("lock", s.id) }, "Lock"),
    s.status === "finished" && room.status === "open" && h("button", { className: "tiny", onclick: () => act("reopen", s.id) }, "Reopen"),
    s.status !== "absent" && s.status !== "finished" && h("button", { className: "tiny", title: "Let this student use another computer", onclick: () => confirm(`Reset the device for ${s.name}? They can then join from another computer, but answers not yet submitted will be lost.`) && act("device", s.id) }, "Reset device"));
}
function askWhy(s) {
  $("whyname").textContent = "Unlock " + s.name;
  $("reasons").replaceChildren(...["Accident", "Technical problem", "Warned"].map((r) => h("button", { onclick: () => { act("unlock", s.id, { reason: r, extra: $("extra").value }); $("why").close(); } }, r)));
  $("extra").value = 1; $("extrabox").hidden = !room.owner; $("why").showModal();
}
$("cancel").onclick = () => $("why").close();

function draw() {
  const list = room.students, n = (f) => list.filter(f).length;
  document.title = (n((s) => s.status === "locked") ? `(${n((s) => s.status === "locked")} locked) ` : "") + room.title;
  $("title").textContent = room.title; $("code").textContent = room.code; $("link").textContent = room.link;
  $("proctors").textContent = "Watching now: " + room.proctors.join(", ");
  $("start").hidden = room.status === "open"; $("start").textContent = room.status === "ended" ? "Reopen quiz" : "Start quiz";
  $("end").hidden = room.status !== "open" || !room.owner; $("checker").hidden = !room.owner || !room.codes;
  $("toggle").hidden = $("attempts").hidden = !room.owner; $("toggle").textContent = room.linkOpen ? "Close link" : "Open link"; $("closed").hidden = room.linkOpen;
  if (document.activeElement !== $("max")) $("max").value = room.max;
  $("counts").replaceChildren(...[["Working", n((s) => s.status === "working" && s.inside && s.online)], ["Locked", n((s) => s.status === "locked")], ["Ready", n((s) => s.status === "ready")], ["Finished", n((s) => s.status === "finished")], ["Not joined", n((s) => s.status === "absent")]].map(([t, c]) => h("div", {}, h("b", {}, String(c)), t)));
  const hot = list.filter(urgent).sort((a, b) => (b.status === "locked") - (a.status === "locked"));
  $("alerts").replaceChildren(...(hot.length ? hot.map(row) : [h("p", { className: "soft" }, room.status === "open" ? "Everyone is fine right now." : room.status === "ended" ? "The quiz has ended." : "The quiz has not started.")]));
  const f = $("find").value.trim().toLowerCase();
  $("rest").replaceChildren(...list.filter((s) => !urgent(s) && s.name.toLowerCase().includes(f)).map(row));
  $("log").replaceChildren(...room.events.map((e) => h("div", { className: "row" }, h("time", {}, new Date(e.at).toLocaleTimeString()), h("div", { className: "grow" }, h("bdi", {}, e.name || ""), e.name ? " " : "", e.type, e.detail ? `: ${e.detail}` : "", e.actor ? h("span", { className: "soft" }, ` by ${e.actor}`) : null))));
}
function beep() {
  if (!sound) return;
  const o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = 740; g.gain.value = 0.12;
  o.connect(g).connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.18);
}
function connect() {
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/room?id=${id}`); keepAlive(ws);
  ws.onmessage = (m) => {
    $("lost").hidden = true;
    if (m.data === "pong") return;
    const d = JSON.parse(m.data);
    if (d.type === "room") room = d;
    else { // only the changes arrive
      const { students, events, ...meta } = d, changed = new Map(students.map((s) => [s.id, s])), have = new Set(room.events.map((e) => e.id));
      Object.assign(room, meta, { type: "room" });
      room.students = room.students.map((s) => changed.get(s.id) || s);
      room.events = [...events.filter((e) => !have.has(e.id)), ...room.events].sort((a, b) => b.id - a.id).slice(0, 100);
    }
    const top = room.events[0]?.id || 0;
    if (lastEvent !== null && room.events.some((e) => e.id > lastEvent && LOUD.includes(e.type))) beep();
    lastEvent = top; draw();
  };
  ws.onclose = async () => {
    if (ws.done) return; ws.done = true;
    $("lost").hidden = false;
    try { const me = await api("/api/me"); if (!me.quizzes.some((q) => q.id === id)) return (location.href = "/"); } catch (e) { if (e.status === 401) return (location.href = "/"); }
    setTimeout(connect, 2000);
  };
}
connect();
$("csv").href = `/api/quizzes/${id}/log.csv`;
$("find").oninput = () => room && draw();
$("ccode").onclick = (e) => copy(e.target, room.code); $("clink").onclick = (e) => copy(e.target, room.link);
$("toggle").onclick = () => act("link", null, { open: !room.linkOpen });
$("setmax").onclick = () => act("max", null, { max: $("max").value });
$("start").onclick = () => act("start");
$("end").onclick = () => { const w = room.students.filter((s) => s.status === "working" || s.status === "locked").length; if (confirm(w ? `${w} students have not finished. End the quiz and close their forms?` : "End the quiz?")) act("end"); };
$("sound").onclick = async (e) => { sound = !sound; audio ||= new AudioContext(); await audio.resume(); e.target.textContent = sound ? "Sound on" : "Sound off"; e.target.setAttribute("aria-pressed", sound); beep(); };
$("check").onclick = async () => {
  try {
    const r = await api(`/api/quizzes/${id}/check`, { codes: $("codes").value });
    $("result").replaceChildren(h("p", {}, r.issues.length ? `${r.checked} responses checked. Look at these:` : `${r.checked} responses checked. No problems found.`), h("ol", {}, ...r.issues.map((i) => h("li", { dir: "auto" }, i))));
  } catch (e) { $("result").textContent = e.message; }
};
