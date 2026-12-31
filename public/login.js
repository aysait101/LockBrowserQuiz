import { $, api } from "./common.js";
const fail = (e) => ($("err").textContent = e.message);
const done = () => location.reload();
try {
  const c = await api("/api/config");
  $("who").textContent = `For teachers with ${c.domains.map((d) => "@" + d).join(" or ")} accounts.`;
  if (c.demo) {
    $("demo").hidden = false; $("email").value = "teacher@" + c.domains[0];
    $("demo").onsubmit = (e) => { e.preventDefault(); api("/api/demo-login", { email: $("email").value }).then(done, fail); };
  } else {
    const s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client";
    s.onerror = () => fail(new Error("Google sign-in could not load. Check your connection."));
    s.onload = () => {
      google.accounts.id.initialize({ client_id: c.clientId, nonce: c.nonce, ...(c.domains.length === 1 ? { hd: c.domains[0] } : {}), callback: (r) => api("/api/login", { credential: r.credential }).then(done, fail) });
      google.accounts.id.renderButton($("google"), { theme: "outline", size: "large", text: "signin_with" });
    };
    document.head.append(s);
  }
} catch (e) { fail(e); }
