export const $ = (id) => document.getElementById(id);
// Builds elements with textContent, so names typed by people can never run as code.
export function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k.startsWith("on") ? e.addEventListener(k.slice(2), v) : k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids.filter((x) => x != null && x !== false)); return e;
}
export async function api(path, body, method = body ? "POST" : "GET") {
  let r;
  try { r = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body && JSON.stringify(body) }); }
  catch { throw new Error("Could not reach the server. Check your connection."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || "Something went wrong."), { status: r.status });
  return d;
}
export async function copy(btn, text) {
  const old = btn.textContent;
  try { await navigator.clipboard.writeText(text); btn.textContent = "Copied"; } catch { prompt("Copy this:", text); }
  setTimeout(() => (btn.textContent = old), 1500);
}
// Cloudflare answers these pings itself. No answer means the connection is dead, so reconnect.
export function keepAlive(ws) {
  let last = Date.now();
  ws.addEventListener("message", () => (last = Date.now()));
  const t = setInterval(() => { if (Date.now() - last > 50000) { clearInterval(t); ws.close(4000); ws.dispatchEvent(new CloseEvent("close", { code: 4000 })); } else if (ws.readyState === 1) ws.send("ping"); }, 20000);
  ws.addEventListener("close", () => clearInterval(t));
}
