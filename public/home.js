import { $, h, api } from "./common.js";
const LABEL = { waiting: ["Not started", ""], open: ["Open", "green"], ended: ["Ended", ""] };
async function load() {
  const me = await api("/api/me"); $("me").textContent = me.email;
  $("list").replaceChildren(...(me.quizzes.length ? me.quizzes.map((q) => h("div", { className: "row" },
    h("div", { className: "grow" }, h("div", { dir: "auto" }, q.title), h("div", { className: "small soft" }, `${q.students} students · ${new Date(q.created).toLocaleDateString()}${q.mine ? "" : " · proctor"}`)),
    h("span", { className: "tag " + LABEL[q.status][1] }, LABEL[q.status][0]), h("a", { className: "btn", href: "/room/" + q.id }, "Open"),
    q.mine && h("button", { className: "danger", onclick: async () => { if (confirm(`Delete "${q.title}" and its log? This cannot be undone.`)) { await api("/api/quizzes/" + q.id, null, "DELETE").catch((e) => alert(e.message)); load(); } } }, "Delete"))) : [h("p", { className: "soft" }, "No rooms yet. Create one above, or join with a room code.")]));
}
load().catch((e) => ($("err").textContent = e.message));
$("out").onclick = () => api("/api/logout", {}).then(() => location.reload());
$("new").onsubmit = async (e) => {
  e.preventDefault(); $("err").textContent = ""; $("make").textContent = "Checking the form…"; $("make").disabled = true;
  try {
    const r = await api("/api/quizzes", { title: $("title").value, formLink: $("link").value, students: $("names").value, maxExits: $("max").value, sections: $("sections").checked });
    const go = () => (location.href = "/room/" + r.id);
    if (!r.warning) return go();
    $("warning").textContent = r.warning; $("go").onclick = go; $("made").onclose = go; $("made").showModal();
  } catch (x) { $("err").textContent = x.message; }
  $("make").textContent = "Create room"; $("make").disabled = false;
};
$("join").onsubmit = (e) => { e.preventDefault(); api("/api/join", { code: $("code").value }).then((r) => (location.href = "/room/" + r.id), (x) => ($("jerr").textContent = x.message)); };
