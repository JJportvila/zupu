import { json, err, hashPassword, timingEqual, makeMemberCookie, getMember, cleanExtra } from "../../_lib.js";

const now = () => new Date().toISOString();
const EMAIL_RX = /^[^@\s]{1,64}@[^@\s]{1,200}\.[^@\s]{2,}$/;

async function tooMany(env, ip, tag, limit) {
  const t = Date.now();
  await env.DB.prepare("DELETE FROM login_attempts WHERE ts<?").bind(t - 600000).run();
  const { results } = await env.DB.prepare("SELECT COUNT(*) c FROM login_attempts WHERE ip=?").bind(tag + ip).all();
  return results[0].c >= limit;
}
const bump = (env, ip, tag) => env.DB.prepare("INSERT INTO login_attempts(ip,ts) VALUES(?,?)").bind(tag + ip, Date.now()).run();

export async function onRequest({ request, env, params }) {
  const path = params.path || [];
  const a = path[0];
  const ip = request.headers.get("CF-Connecting-IP") || "?";
  const method = request.method;
  if (method !== "GET" && request.headers.get("X-Requested-With") !== "zupu") return err("请求不合法", 403);
  if (!env.SESSION_SECRET) return err("服务器未配置", 500);
  try {
    // ---- 注册 ----
    if (a === "register" && method === "POST") {
      if (await tooMany(env, ip, "reg:", 5)) return err("操作太频繁，请稍后再试", 429);
      const b = await request.json();
      const email = String(b.email || "").trim().toLowerCase();
      const name = String(b.name || "").trim();
      const pw = String(b.password || "");
      if (!EMAIL_RX.test(email)) return err("邮箱格式不对");
      if (name.length < 1 || name.length > 20) return err("请填写真实姓名（1-20 个字）");
      if (pw.length < 8 || pw.length > 100) return err("密码至少 8 位");
      const person = b.person_id ? parseInt(b.person_id, 10) : null;
      if (person) {
        const p = await env.DB.prepare("SELECT id FROM persons WHERE id=?").bind(person).first();
        if (!p) return err("找不到你选择的族谱人物");
      }
      const dup = await env.DB.prepare("SELECT id FROM members WHERE email=?").bind(email).first();
      if (dup) { await bump(env, ip, "reg:"); return err("这个邮箱已经注册过了"); }
      const { hash, salt } = await hashPassword(pw);
      const ins = await env.DB.prepare("INSERT INTO members(email,name,phone,pw_hash,salt,status,person_id,note,created_at,last_login) VALUES(?,?,?,?,?,'active',?,?,?,?)")
        .bind(email, name, String(b.phone || "").slice(0, 30), hash, salt, person, String(b.note || "").slice(0, 300), now(), now()).run();
      await bump(env, ip, "reg:");
      // 注册即生效并自动登录；只有“修改资料”才需要管理员审核
      const c = await makeMemberCookie(env, ins.meta.last_row_id);
      return json({ ok: true, name, token: c, expires_days: 30, message: "注册成功，已自动登录。你提交的补充资料会由管理员审核后生效。" }, 200,
        { "Set-Cookie": `zm=${c}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax` });
    }
    // ---- 登录 ----
    if (a === "login" && method === "POST") {
      if (await tooMany(env, ip, "mlg:", 8)) return err("尝试次数太多，请 10 分钟后再试", 429);
      const b = await request.json();
      const email = String(b.email || "").trim().toLowerCase();
      const row = await env.DB.prepare("SELECT * FROM members WHERE email=?").bind(email).first();
      let ok = false;
      if (row) { const { hash } = await hashPassword(String(b.password || ""), row.salt); ok = timingEqual(hash, row.pw_hash); }
      else await hashPassword("x", null); // 抹平时间差
      if (!ok) { await bump(env, ip, "mlg:"); return err("邮箱或密码不对", 401); }
      if (row.status === "pending") return err("账号还在等待管理员审核，通过后才能登录", 403);
      if (row.status !== "active") return err("账号已被停用，请联系管理员", 403);
      await env.DB.prepare("UPDATE members SET last_login=? WHERE id=?").bind(now(), row.id).run();
      const c = await makeMemberCookie(env, row.id);
      return json({ ok: true, name: row.name, token: c, expires_days: 30 }, 200, { "Set-Cookie": `zm=${c}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax` });
    }
    if (a === "logout" && method === "POST") {
      return json({ ok: true }, 200, { "Set-Cookie": "zm=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
    }
    const me = await getMember(request, env);
    if (a === "me") return json({ ok: true, member: me ? { name: me.name, email: me.email, person_id: me.person_id } : null });
    if (!me) return err("请先登录会员", 401);

    // ---- 提交补充资料 ----
    if (a === "submit" && method === "POST") {
      const b = await request.json();
      const pid = parseInt(b.person_id, 10);
      const p = await env.DB.prepare("SELECT id FROM persons WHERE id=?").bind(pid).first();
      if (!p) return err("找不到这个人");
      const { results: cnt } = await env.DB.prepare("SELECT COUNT(*) c FROM submissions WHERE member_id=? AND status='pending'").bind(me.id).all();
      if (cnt[0].c >= 30) return err("你还有太多待审核的提交，请等管理员处理后再提交");
      const o = cleanExtra(b);
      const note = String(b.note || "").trim().slice(0, 500);
      if (!Object.values(o).some((v) => v) && !note) return err("请至少填写一项");
      delete o.privacy;
      await env.DB.prepare("INSERT INTO submissions(member_id,person_id,kind,payload,status,created_at) VALUES(?,?,'info',?,'pending',?)")
        .bind(me.id, pid, JSON.stringify({ ...o, note }), now()).run();
      return json({ ok: true, message: "已提交，等待管理员审核。" });
    }
    // ---- 提交照片（已在浏览器里压缩成 JPEG）----
    if (a === "photo" && method === "POST") {
      const pid = parseInt(new URL(request.url).searchParams.get("person"), 10);
      const p = await env.DB.prepare("SELECT id FROM persons WHERE id=?").bind(pid).first();
      if (!p) return err("找不到这个人");
      const buf = await request.arrayBuffer();
      if (buf.byteLength < 500 || buf.byteLength > 2.5 * 1024 * 1024) return err("照片大小不合适（需小于 2.5MB）");
      const u8 = new Uint8Array(buf);
      if (!(u8[0] === 0xff && u8[1] === 0xd8)) return err("只支持 JPEG 照片");
      const { results: cnt } = await env.DB.prepare("SELECT COUNT(*) c FROM submissions WHERE member_id=? AND status='pending'").bind(me.id).all();
      if (cnt[0].c >= 30) return err("你还有太多待审核的提交");
      const r = await env.DB.prepare("INSERT INTO submissions(member_id,person_id,kind,payload,status,created_at) VALUES(?,?,'photo','{}','pending',?)").bind(me.id, pid, now()).run();
      const sid = r.meta.last_row_id;
      await env.PH.put(`pending/${sid}.jpg`, buf, { httpMetadata: { contentType: "image/jpeg" } });
      return json({ ok: true, message: "照片已提交，等待管理员审核。" });
    }
    if (a === "mine" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT s.id,s.person_id,s.kind,s.status,s.created_at,s.review_note,p.name FROM submissions s LEFT JOIN persons p ON p.id=s.person_id WHERE s.member_id=? ORDER BY s.id DESC LIMIT 50").bind(me.id).all();
      return json({ ok: true, items: results });
    }
    return err("没有这个接口", 404);
  } catch (e) {
    return err(e.message || String(e), 400);
  }
}
