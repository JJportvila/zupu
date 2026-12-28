import { json, err, sha256hex, timingEqual, makeSession } from "../_lib.js";

export async function onRequestPost({ request, env }) {
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) return err("服务器还没有设置管理员密码", 500);
  const ip = request.headers.get("CF-Connecting-IP") || "?";
  const now = Date.now();
  await env.DB.prepare("DELETE FROM login_attempts WHERE ts<?").bind(now - 600000).run();
  const { results } = await env.DB.prepare("SELECT COUNT(*) c FROM login_attempts WHERE ip=?").bind(ip).all();
  if (results[0].c >= 8) return err("尝试次数太多，请 10 分钟后再试", 429);
  let body = {};
  try { body = await request.json(); } catch (e) {}
  const a = await sha256hex(String(body.password || ""));
  const b = await sha256hex(env.ADMIN_PASSWORD);
  if (!timingEqual(a, b)) {
    await env.DB.prepare("INSERT INTO login_attempts(ip,ts) VALUES(?,?)").bind(ip, now).run();
    return err("密码不对", 401);
  }
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip=?").bind(ip).run();
  const tok = await makeSession(env, 30);
  return json({ ok: true }, 200, {
    "Set-Cookie": `zs=${tok}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Strict`,
  });
}
