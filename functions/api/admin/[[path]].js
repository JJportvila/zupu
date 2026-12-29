import { json, err, checkSession, rowArr, attachSpouses, markDirty, getSnapshot, getSettings, cleanExtra, saveExtra } from "../../_lib.js";

const TEXT_FIELDS = { name: 40, courtesy: 40, alias: 60, rank: 20, zibei: 4, hui: 40, honor: 10, office: 120, jia: 20, fang: 60, village: 40, wtype: 6, gender: 4, lineage: 10, spouses: 400, born: 60, died: 60, residence: 120, notes: 4000, source_text: 6000 };
const KINDS = ["son", "adopted", "married", "daughter", "wife"];
const STATUS = ["auto", "verified"];

const now = () => new Date().toISOString();

// 只保留允许修改的字段，并做类型/长度检查
function clean(body) {
  const f = {};
  for (const [k, max] of Object.entries(TEXT_FIELDS)) {
    if (body[k] !== undefined) f[k] = String(body[k]).trim().slice(0, max);
  }
  if (body.source !== undefined && body.source_text === undefined) f.source_text = String(body.source).trim().slice(0, TEXT_FIELDS.source_text); // 前端字段名 source
  if ("generation" in body) f.generation = body.generation === null || body.generation === "" ? null : parseInt(body.generation, 10);
  if ("father_id" in body) f.father_id = body.father_id === null || body.father_id === "" ? null : parseInt(body.father_id, 10);
  if ("mother_id" in body) f.mother_id = body.mother_id === null || body.mother_id === "" ? null : parseInt(body.mother_id, 10);
  for (const k of ["wuhou", "early"]) if (k in body) f[k] = (body[k] === 1 || body[k] === "1" || body[k] === true) ? 1 : 0;
  if ("bio_father_id" in body) f.bio_father_id = body.bio_father_id === null || body.bio_father_id === "" ? null : parseInt(body.bio_father_id, 10);
  if ("page" in body) f.page = body.page === null || body.page === "" ? null : parseInt(body.page, 10);
  if ("sort" in body) f.sort = parseInt(body.sort, 10) || 0;
  if (body.kind !== undefined) { if (!KINDS.includes(body.kind)) throw new Error("关系类型不对"); f.kind = body.kind; }
  if (body.status !== undefined) { if (!STATUS.includes(body.status)) throw new Error("状态不对"); f.status = body.status; }
  for (const k of ["generation", "father_id", "mother_id", "bio_father_id", "page"]) if (k in f && f[k] !== null && !Number.isInteger(f[k])) throw new Error(k + " 必须是整数");
  if ("name" in f && !f.name) throw new Error("姓名不能为空");
  return f;
}

const getP = async (env, id) => env.DB.prepare("SELECT * FROM persons WHERE id=?").bind(id).first();

// 某人的全部后代 id（不含自己）
async function descendants(env, id) {
  const { results } = await env.DB.prepare(
    "WITH RECURSIVE d(id) AS (SELECT id FROM persons WHERE father_id=?1 UNION ALL SELECT p.id FROM persons p JOIN d ON p.father_id=d.id) SELECT id FROM d"
  ).bind(id).all();
  return results.map((r) => r.id);
}

async function rowsByIds(env, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const { results } = await env.DB.prepare(`SELECT * FROM persons WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all();
    out.push(...results);
  }
  await attachSpouses(env, out);
  return out.map(rowArr);
}

async function audit(env, action, personId, label, before, after, extra) {
  await env.DB.prepare("INSERT INTO audit_log(ts,action,person_id,label,before,after,extra) VALUES(?,?,?,?,?,?,?)")
    .bind(now(), action, personId, label, JSON.stringify(before ?? null), JSON.stringify(after ?? null), JSON.stringify(extra ?? null)).run();
}

// ---- 修改一个人；如果代数变了，整支后代的代数同步平移 ----
async function applyUpdate(env, id, f, opts = {}) {
  const cur = await getP(env, id);
  if (!cur) throw new Error("找不到这个人");
  f = { ...f };
  if ("father_id" in f && f.father_id !== cur.father_id) {
    if (f.father_id !== null) {
      const fa = await getP(env, f.father_id);
      if (!fa) throw new Error("找不到选择的父亲");
      if (f.father_id === id) throw new Error("不能把自己设为自己的父亲");
      const desc = await descendants(env, id);
      if (desc.includes(f.father_id)) throw new Error("不能把自己的后代设为父亲（会形成循环）");
      if (!("generation" in f) && fa.generation !== null) f.generation = fa.generation + 1;
    }
  }
  let delta = 0;
  if ("generation" in f && f.generation !== null && cur.generation !== null && f.generation !== cur.generation) delta = f.generation - cur.generation;
  const keys = Object.keys(f).filter((k) => f[k] !== cur[k]);
  if (!keys.length) return { before: {}, after: {}, delta: 0, changed: await rowsByIds(env, [id]) };
  const before = {}, after = {};
  keys.forEach((k) => { before[k] = cur[k]; after[k] = f[k]; });
  const sets = keys.map((k) => `${k}=?`).concat("updated_at=?");
  await env.DB.prepare(`UPDATE persons SET ${sets.join(",")} WHERE id=?`).bind(...keys.map((k) => f[k]), now(), id).run();
  let ids = [id];
  if (delta) {
    const desc = await descendants(env, id);
    if (desc.length) {
      for (let i = 0; i < desc.length; i += 80) {
        const part = desc.slice(i, i + 80);
        await env.DB.prepare(`UPDATE persons SET generation=generation+? WHERE id IN (${part.map(() => "?").join(",")}) AND generation IS NOT NULL`).bind(delta, ...part).run();
      }
      ids = ids.concat(desc);
    }
  }
  return { before, after, delta, changed: await rowsByIds(env, ids) };
}

async function listAudit(env) {
  const { results } = await env.DB.prepare("SELECT id,ts,action,person_id,label,undone FROM audit_log ORDER BY id DESC LIMIT 200").all();
  return results;
}

export async function onRequest({ request, env, params }) {
  if (!(await checkSession(request, env))) return err("请先登录", 401);
  const method = request.method;
  if (method !== "GET" && request.headers.get("X-Requested-With") !== "zupu") return err("请求不合法", 403);
  const path = params.path || [];
  const [a, b] = path;
  let body = {};
  if (method !== "GET" && method !== "DELETE" && a !== "photo") {
    try { body = await request.json(); } catch (e) { return err("请求内容不是 JSON"); }
  }
  try {
    // ---------- 纪念日 / 葬地 / 照片 ----------
    if (a === "extras" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM person_extra").all();
      return json({ ok: true, items: results });
    }
    if (a === "extra" && b && method === "PUT") {
      const id = parseInt(b, 10);
      if (!(await getP(env, id))) return err("找不到这个人", 404);
      await saveExtra(env, id, cleanExtra(body));
      return json({ ok: true, extra: await env.DB.prepare("SELECT * FROM person_extra WHERE person_id=?").bind(id).first() });
    }
    if (a === "photo" && b && method === "POST") {
      const id = parseInt(b, 10);
      if (!(await getP(env, id))) return err("找不到这个人", 404);
      const buf = await request.arrayBuffer();
      const u8 = new Uint8Array(buf);
      if (buf.byteLength < 500 || buf.byteLength > 3 * 1024 * 1024 || !(u8[0] === 0xff && u8[1] === 0xd8)) return err("需要 3MB 以内的 JPEG 照片");
      await env.PH.put(`p/${id}.jpg`, buf, { httpMetadata: { contentType: "image/jpeg" } });
      await saveExtra(env, id, { photo: 1 });
      return json({ ok: true });
    }
    if (a === "photo" && b && method === "DELETE") {
      const id = parseInt(b, 10);
      await env.PH.delete(`p/${id}.jpg`);
      await saveExtra(env, id, { photo: 0 });
      return json({ ok: true });
    }
    // ---------- 会员 ----------
    if (a === "members" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT m.id,m.email,m.name,m.phone,m.status,m.person_id,m.note,m.created_at,m.last_login,p.name AS pname,p.generation AS pgen FROM members m LEFT JOIN persons p ON p.id=m.person_id ORDER BY CASE m.status WHEN 'pending' THEN 0 ELSE 1 END, m.id DESC").all();
      return json({ ok: true, items: results });
    }
    if (a === "member" && b && method === "PATCH") {
      const id = parseInt(b, 10);
      if (body.status !== undefined) {
        if (!["pending", "active", "banned"].includes(body.status)) return err("状态不对");
        await env.DB.prepare("UPDATE members SET status=? WHERE id=?").bind(body.status, id).run();
      }
      if (body.person_id !== undefined) await env.DB.prepare("UPDATE members SET person_id=? WHERE id=?").bind(body.person_id ? parseInt(body.person_id, 10) : null, id).run();
      return json({ ok: true });
    }
    if (a === "member" && b && method === "DELETE") {
      await env.DB.prepare("DELETE FROM members WHERE id=?").bind(parseInt(b, 10)).run();
      return json({ ok: true });
    }
    // ---------- 会员提交的补充资料 ----------
    if (a === "subs" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT s.*,m.name AS mname,m.email AS memail,p.name AS pname,p.generation AS pgen,p.page AS ppage FROM submissions s LEFT JOIN members m ON m.id=s.member_id LEFT JOIN persons p ON p.id=s.person_id ORDER BY CASE s.status WHEN 'pending' THEN 0 ELSE 1 END, s.id DESC LIMIT 300").all();
      return json({ ok: true, items: results });
    }
    if (a === "subphoto" && b && method === "GET") {
      const o = await env.PH.get(`pending/${parseInt(b, 10)}.jpg`);
      if (!o) return err("没有这张图", 404);
      return new Response(o.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=600" } });
    }
    if (a === "sub" && b && method === "POST") {
      const id = parseInt(b, 10);
      const sub = await env.DB.prepare("SELECT * FROM submissions WHERE id=?").bind(id).first();
      if (!sub) return err("找不到", 404);
      if (sub.status !== "pending") return err("这条已经处理过了");
      if (body.action === "reject") {
        await env.DB.prepare("UPDATE submissions SET status='rejected',reviewed_at=?,review_note=? WHERE id=?").bind(now(), String(body.note || "").slice(0, 200), id).run();
        if (sub.kind === "photo") await env.PH.delete(`pending/${id}.jpg`);
        return json({ ok: true });
      }
      if (body.action !== "approve") return err("操作不对");
      if (sub.kind === "photo") {
        const o = await env.PH.get(`pending/${id}.jpg`);
        if (!o) return err("照片文件不存在");
        await env.PH.put(`p/${sub.person_id}.jpg`, await o.arrayBuffer(), { httpMetadata: { contentType: "image/jpeg" } });
        await env.PH.delete(`pending/${id}.jpg`);
        await saveExtra(env, sub.person_id, { photo: 1 });
      } else {
        const pl = JSON.parse(sub.payload);
        const o = {};
        for (const k of ["bsolar", "blunar", "dsolar", "dlunar", "burial"]) if (pl[k]) o[k] = pl[k];
        if (Object.keys(o).length) await saveExtra(env, sub.person_id, o);
        if (pl.note) {
          const cur = await getP(env, sub.person_id);
          await env.DB.prepare("UPDATE persons SET notes=? WHERE id=?").bind(((cur.notes ? cur.notes + " " : "") + "（族人补充：" + pl.note + "）").slice(0, 4000), sub.person_id).run();
          await markDirty(env);
        }
      }
      await env.DB.prepare("UPDATE submissions SET status='approved',reviewed_at=? WHERE id=?").bind(now(), id).run();
      return json({ ok: true });
    }

    // ---------- 高清原图（来自原 PDF，仅管理员可看）----------
    if (a === "hd" && b && method === "GET") {
      const n = parseInt(b, 10);
      if (!(n >= 1 && n <= 777) || !env.HD) return err("没有这张图", 404);
      const o = await env.HD.get(String(n).padStart(4, "0") + ".jpg");
      if (!o) return err("没有这张图", 404);
      return new Response(o.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
    }
    // ---------- 读取 ----------
    if (a === "me") return json({ ok: true });
    if (a === "snapshot" && method === "GET") {
      return new Response(await getSnapshot(env, true), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (a === "audit" && method === "GET") return json({ ok: true, items: await listAudit(env) });
    if (a === "settings") {
      if (method === "GET") return json({ ok: true, settings: await getSettings(env) });
      const email = String(body.reportEmail || "").trim();
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("邮箱格式不对");
      await env.DB.batch([
        env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('noindex',?)").bind(body.noindex ? "1" : "0"),
        env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('reportEmail',?)").bind(email),
      ]);
      return json({ ok: true });
    }
    if (a === "pages") {
      if (method === "GET") {
        const { results } = await env.DB.prepare("SELECT page,text FROM page_edits ORDER BY page").all();
        return json({ ok: true, items: results });
      }
    }
    if (a === "pics" && b && method === "PUT") {
      const n = parseInt(b, 10);
      if (!(n >= 1 && n <= 777)) return err("页码不对");
      if (body.revert) {
        await env.DB.prepare("DELETE FROM page_pics WHERE page=?").bind(n).run();
        return json({ ok: true });
      }
      const bx = body.boxes;
      if (!Array.isArray(bx) || bx.length > 12) return err("照片区域数量不对");
      const clean = bx.map((r) => {
        const o = { x: +r.x, y: +r.y, w: +r.w, h: +r.h };
        const rot = [0, 90, 180, 270].includes(+r.r) ? +r.r : 0;
        if (![o.x, o.y, o.w, o.h].every((v) => Number.isFinite(v))) throw new Error("区域数值不对");
        o.x = Math.min(0.98, Math.max(0, o.x)); o.y = Math.min(0.98, Math.max(0, o.y));
        o.w = Math.min(1 - o.x, Math.max(0.02, o.w)); o.h = Math.min(1 - o.y, Math.max(0.02, o.h));
        for (const k of Object.keys(o)) o[k] = Math.round(o[k] * 10000) / 10000;
        if (rot) o.r = rot;
        return o;
      });
      await env.DB.prepare("INSERT OR REPLACE INTO page_pics(page,boxes,updated_at) VALUES(?,?,?)").bind(n, JSON.stringify(clean), now()).run();
      return json({ ok: true });
    }
    if (a === "page" && b) {
      const n = parseInt(b, 10);
      if (!(n >= 1 && n <= 5000)) return err("页码不对");
      if (method === "PUT") {
        const t = String(body.text ?? "");
        if (body.revert) await env.DB.prepare("DELETE FROM page_edits WHERE page=?").bind(n).run();
        else await env.DB.prepare("INSERT OR REPLACE INTO page_edits(page,text,updated_at) VALUES(?,?,?)").bind(n, t.slice(0, 20000), now()).run();
        return json({ ok: true });
      }
    }

    // ---------- 新增 ----------
    if (a === "person" && !b && method === "POST") {
      const f = clean(body);
      if (!f.name) return err("姓名不能为空");
      if (!f.gender) f.gender = (f.kind === "wife" || f.kind === "daughter") ? "女" : "男"; // 默认男
      if (f.father_id) {
        const fa = await getP(env, f.father_id);
        if (!fa) return err("找不到选择的父亲");
        if (f.generation === undefined && fa.generation !== null) f.generation = fa.generation + 1;
        if (f.page === undefined && fa.page) f.page = fa.page;
        for (const k of ['jia', 'fang', 'village']) if (f[k] === undefined && fa[k]) f[k] = fa[k]; // 新增子女沿用父亲的甲、房派、村落
      }
      const cols = Object.keys(f);
      const r = await env.DB.prepare(`INSERT INTO persons(${cols.join(",")},status,updated_at) VALUES(${cols.map(() => "?").join(",")},?,?)`)
        .bind(...cols.map((k) => f[k]), f.status || "verified", now()).run();
      const id = r.meta.last_row_id;
      const row = await getP(env, id);
      await audit(env, "create", id, f.name, null, rowArr(row), null);
      await markDirty(env);
      return json({ ok: true, id, rows: await rowsByIds(env, [id]) });
    }

    // ---------- 配偶关联（双向）----------
    if (a === "spouse" && method === "POST") {
      const x = parseInt(body.a, 10), y = parseInt(body.b, 10);
      if (!x || !y || x === y) return err("参数不对");
      if (!(await getP(env, x)) || !(await getP(env, y))) return err("找不到这个人", 404);
      await env.DB.batch([
        env.DB.prepare("INSERT OR IGNORE INTO spouse_links(person_id,spouse_id) VALUES(?,?)").bind(x, y),
        env.DB.prepare("INSERT OR IGNORE INTO spouse_links(person_id,spouse_id) VALUES(?,?)").bind(y, x),
      ]);
      await audit(env, "spouse", x, "关联配偶", null, { a: x, b: y }, { link: [x, y] });
      await markDirty(env);
      return json({ ok: true, rows: await rowsByIds(env, [x, y]) });
    }
    if (a === "spouse" && method === "DELETE") {
      const u = new URL(request.url);
      const x = parseInt(u.searchParams.get("a"), 10), y = parseInt(u.searchParams.get("b"), 10);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM spouse_links WHERE person_id=? AND spouse_id=?").bind(x, y),
        env.DB.prepare("DELETE FROM spouse_links WHERE person_id=? AND spouse_id=?").bind(y, x),
        env.DB.prepare("UPDATE persons SET mother_id=NULL WHERE (father_id=? AND mother_id=?) OR (father_id=? AND mother_id=?)").bind(x, y, y, x),
      ]);
      await audit(env, "unspouse", x, "取消配偶关联", { a: x, b: y }, null, { link: [x, y] });
      await markDirty(env);
      return json({ ok: true, rows: await rowsByIds(env, [x, y]) });
    }

    // ---------- 修改 ----------
    if (a === "person" && b && method === "PATCH") {
      const id = parseInt(b, 10);
      const cf = clean(body);
      if (cf.father_id) { const me0 = await getP(env, id); if (me0 && me0.kind === "wife") return err("妻子条目不能设父亲（书里不记妻子的父亲）。如果她其实是女儿，请先把类型改为女儿。"); }
      const r = await applyUpdate(env, id, cf);
      const cur = await getP(env, id);
      if (Object.keys(r.after).length) {
        await audit(env, "update", id, cur.name, r.before, r.after, { delta: r.delta });
        await markDirty(env);
      }
      return json({ ok: true, rows: r.changed });
    }

    // ---------- 删除 ----------
    if (a === "person" && b && method === "DELETE") {
      const id = parseInt(b, 10);
      const url = new URL(request.url);
      const mode = url.searchParams.get("mode") === "orphan" ? "orphan" : "up";
      const cur = await getP(env, id);
      if (!cur) return err("找不到这个人", 404);
      const { results: kids } = await env.DB.prepare("SELECT id FROM persons WHERE father_id=?").bind(id).all();
      const kidIds = kids.map((k) => k.id);
      const newFather = mode === "up" ? cur.father_id : null;
      if (kidIds.length) await env.DB.prepare("UPDATE persons SET father_id=? WHERE father_id=?").bind(newFather, id).run();
      await env.DB.prepare("DELETE FROM persons WHERE id=?").bind(id).run();
      await audit(env, "delete", id, cur.name, cur, null, { children: kidIds });
      await markDirty(env);
      return json({ ok: true, deleted: [id], rows: await rowsByIds(env, kidIds) });
    }

    // ---------- 合并（把 source 的后代挪给 target，删掉 source）----------
    if (a === "merge" && method === "POST") {
      const sid = parseInt(body.source, 10), tid = parseInt(body.target, 10);
      if (!sid || !tid || sid === tid) return err("请选择两个不同的人");
      const s = await getP(env, sid), t = await getP(env, tid);
      if (!s || !t) return err("找不到人物");
      if ((await descendants(env, sid)).includes(tid)) return err("不能合并到自己的后代");
      const { results: kids } = await env.DB.prepare("SELECT id FROM persons WHERE father_id=?").bind(sid).all();
      const kidIds = kids.map((k) => k.id);
      const tBefore = { notes: t.notes, spouses: t.spouses, courtesy: t.courtesy, alias: t.alias, born: t.born, died: t.died, residence: t.residence };
      const tAfter = {
        notes: [t.notes, `（合并自：${s.source_text || s.name}）`].filter(Boolean).join(" ").slice(0, 4000),
        spouses: t.spouses || s.spouses, courtesy: t.courtesy || s.courtesy, alias: t.alias || s.alias,
        born: t.born || s.born, died: t.died || s.died, residence: t.residence || s.residence,
      };
      if (kidIds.length) await env.DB.prepare("UPDATE persons SET father_id=? WHERE father_id=?").bind(tid, sid).run();
      await env.DB.prepare("UPDATE persons SET notes=?,spouses=?,courtesy=?,alias=?,born=?,died=?,residence=?,updated_at=? WHERE id=?")
        .bind(tAfter.notes, tAfter.spouses, tAfter.courtesy, tAfter.alias, tAfter.born, tAfter.died, tAfter.residence, now(), tid).run();
      await env.DB.prepare("DELETE FROM persons WHERE id=?").bind(sid).run();
      await audit(env, "merge", tid, `${s.name} → ${t.name}`, s, tAfter, { source: sid, children: kidIds, targetBefore: tBefore });
      await markDirty(env);
      return json({ ok: true, deleted: [sid], rows: await rowsByIds(env, [tid, ...kidIds]) });
    }

    // ---------- 撤销 ----------
    if (a === "undo" && b && method === "POST") {
      const logId = parseInt(b, 10);
      const log = await env.DB.prepare("SELECT * FROM audit_log WHERE id=?").bind(logId).first();
      if (!log) return err("找不到这条记录", 404);
      if (log.undone) return err("这条已经撤销过了");
      const before = JSON.parse(log.before), after = JSON.parse(log.after), extra = JSON.parse(log.extra);
      let rows = [], deleted = [];
      if (log.action === "update") {
        const r = await applyUpdate(env, log.person_id, { ...before, ...(extra?.delta ? {} : {}) });
        rows = r.changed;
      } else if (log.action === "create") {
        const { results: k } = await env.DB.prepare("SELECT id FROM persons WHERE father_id=?").bind(log.person_id).all();
        if (k.length) return err("这个人已经有子女了，请先处理子女再撤销");
        await env.DB.prepare("DELETE FROM persons WHERE id=?").bind(log.person_id).run();
        deleted = [log.person_id];
      } else if (log.action === "delete") {
        const p = before;
        const cols = Object.keys(p);
        await env.DB.prepare(`INSERT INTO persons(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => p[c])).run();
        for (const k of extra.children || []) await env.DB.prepare("UPDATE persons SET father_id=? WHERE id=?").bind(p.id, k).run();
        rows = await rowsByIds(env, [p.id, ...(extra.children || [])]);
      } else if (log.action === "merge") {
        const p = before;
        const cols = Object.keys(p);
        await env.DB.prepare(`INSERT INTO persons(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => p[c])).run();
        for (const k of extra.children || []) await env.DB.prepare("UPDATE persons SET father_id=? WHERE id=?").bind(p.id, k).run();
        const tb = extra.targetBefore;
        await env.DB.prepare("UPDATE persons SET notes=?,spouses=?,courtesy=?,alias=?,born=?,died=?,residence=? WHERE id=?")
          .bind(tb.notes, tb.spouses, tb.courtesy, tb.alias, tb.born, tb.died, tb.residence, log.person_id).run();
        rows = await rowsByIds(env, [p.id, log.person_id, ...(extra.children || [])]);
      } else if (log.action === "spouse") {
        const [x, y] = extra.link;
        await env.DB.batch([env.DB.prepare("DELETE FROM spouse_links WHERE person_id=? AND spouse_id=?").bind(x, y), env.DB.prepare("DELETE FROM spouse_links WHERE person_id=? AND spouse_id=?").bind(y, x)]);
        rows = await rowsByIds(env, [x, y]);
      } else if (log.action === "unspouse") {
        const [x, y] = extra.link;
        await env.DB.batch([env.DB.prepare("INSERT OR IGNORE INTO spouse_links(person_id,spouse_id) VALUES(?,?)").bind(x, y), env.DB.prepare("INSERT OR IGNORE INTO spouse_links(person_id,spouse_id) VALUES(?,?)").bind(y, x)]);
        rows = await rowsByIds(env, [x, y]);
      } else return err("这类操作不能撤销");
      await env.DB.prepare("UPDATE audit_log SET undone=1 WHERE id=?").bind(logId).run();
      await markDirty(env);
      return json({ ok: true, rows, deleted });
    }
    return err("没有这个接口", 404);
  } catch (e) {
    return err(e.message || String(e), 400);
  }
}
