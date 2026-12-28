import { json } from "../_lib.js";

export async function onRequestPost() {
  return json({ ok: true }, 200, { "Set-Cookie": "zs=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" });
}
