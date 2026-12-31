const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I/L
export const utf8 = (s) => new TextEncoder().encode(s);
export const toB64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const decodeJson = (s) => JSON.parse(new TextDecoder().decode(fromB64(s)));
export const token = (n = 18) => toB64(crypto.getRandomValues(new Uint8Array(n)));
export const hash = async (s) => toB64(await crypto.subtle.digest("SHA-256", utf8(s)));
export function code(n) {
  let out = "";
  while (out.length < n) for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) if (b < 248 && out.length < n) out += LETTERS[b % 31];
  return out;
}
export class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
// Errors lose their type between a Worker and a Durable Object, so expected ones travel as data.
export const guard = (fn) => { try { return { value: fn() }; } catch (e) { if (e instanceof Fail) return { error: e.message, status: e.status }; throw e; } };
export const open = async (p) => { const r = await p; if (r.error) throw new Fail(r.status, r.error); return r.value; };
