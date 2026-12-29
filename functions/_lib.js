// 公共工具：JSON 响应、登录会话、快照（把全部人物压成几块 JSON，减少数据库读取次数）

export const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });

export const err = (msg, status = 400) => json({ ok: false, error: msg }, status);

const enc = new TextEncoder();

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256hex(s) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

export async function makeSession(env, days = 30) {
  const exp = Date.now() + days * 86400000;
  const sig = hex(await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode("zupu." + exp)));
  return `${exp}.${sig}`;
}

export async function checkSession(request, env) {
  if (!env.SESSION_SECRET) return false;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(/(?:^|;\s*)zs=([0-9]+)\.([0-9a-f]+)/);
  if (!m) return false;
  if (Number(m[1]) < Date.now()) return false;
  const sig = hex(await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode("zupu." + m[1])));
  return timingEqual(sig, m[2]);
}

export function timingEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- 人物行 <-> 数组 ----------
// 数组顺序：id,name,generation,page,father_id,courtesy,alias,gender,kind,spouses,born,died,residence,notes,source_text,status,sort,lineage
export const rowArr = (p) => [
  p.id, p.name, p.generation, p.page, p.father_id, p.courtesy, p.alias, p.gender, p.kind,
  p.spouses, p.born, p.died, p.residence, p.notes, p.source_text, p.status, p.sort, p.lineage,
  p.mother_id ?? null, p.spids || "", p.rank || "", p.zibei || "", p.hui || "", p.honor || "", p.wuhou || 0, p.early || 0, p.bio_father_id ?? null, p.wtype || "", p.office || "", p.jia || "", p.fang || "", p.village || "", // [23]尊称 [24]无后 [25]早逝 [26]亲生父亲id [27]妻子类型 [28]功名职官 [29]甲 [30]房派 [31]村落 [22]讳 [21]辈字 [18]母亲id [19]已关联的配偶id（逗号分隔）[20]排行（行四十五）
];

// 给人物行补上已关联的配偶 id（spids）
export async function attachSpouses(env, rows) {
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const { results } = await env.DB.prepare(`SELECT person_id,group_concat(spouse_id) s FROM spouse_links WHERE person_id IN (${part.map(() => "?").join(",")}) GROUP BY person_id`).bind(...part).all();
    const m = new Map(results.map((r) => [r.person_id, r.s]));
    for (const r of rows) if (m.has(r.id)) r.spids = m.get(r.id);
  }
  return rows;
}

const CHUNK = 600;

export async function markDirty(env) {
  await env.DB.prepare("INSERT OR REPLACE INTO snapshot(k,v) VALUES('dirty','1')").run();
}

export async function rebuildSnapshot(env) {
  const { results } = await env.DB.prepare("SELECT p.*, (SELECT group_concat(spouse_id) FROM spouse_links WHERE person_id=p.id) AS spids FROM persons p ORDER BY p.id").all();
  const stmts = [env.DB.prepare("DELETE FROM snapshot WHERE k LIKE 'people:%'")];
  for (let i = 0, n = 0; i < results.length; i += CHUNK, n++) {
    const part = JSON.stringify(results.slice(i, i + CHUNK).map(rowArr)).slice(1, -1);
    stmts.push(env.DB.prepare("INSERT INTO snapshot(k,v) VALUES(?,?)").bind("people:" + String(n).padStart(4, "0"), part));
  }
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO snapshot(k,v) VALUES('dirty','0')"));
  stmts.push(env.DB.prepare("INSERT OR REPLACE INTO snapshot(k,v) VALUES('built',?)").bind(String(Date.now())));
  await env.DB.batch(stmts);
}

// force=true：管理后台，有改动就立刻重建；否则至少隔 60 秒才重建
export async function getSnapshot(env, force = false) {
  const { results: meta } = await env.DB.prepare("SELECT k,v FROM snapshot WHERE k IN ('dirty','built')").all();
  const m = Object.fromEntries(meta.map((r) => [r.k, r.v]));
  const none = m.built === undefined;
  const age = Date.now() - Number(m.built || 0);
  if (none || (m.dirty === "1" && (force || age > 60000))) {
    try { await rebuildSnapshot(env); }
    catch (e) { if (none) throw e; /* 写入失败（如免费额度用完）时，继续提供上一次的快照 */ }
  }
  const { results } = await env.DB.prepare("SELECT v FROM snapshot WHERE k LIKE 'people:%' ORDER BY k").all();
  return "[" + results.map((r) => r.v).filter(Boolean).join(",") + "]";
}

export async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key,value FROM settings").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

// ================= 会员 =================
const hexOf = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hashPassword(pw, saltHex) {
  const salt = saltHex ? new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16))) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return { hash: hexOf(bits), salt: hexOf(salt) };
}

async function sign(env, msg) {
  return hex(await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode(msg)));
}

export async function makeMemberCookie(env, id, days = 30) {
  const exp = Date.now() + days * 86400000;
  return `${id}.${exp}.${await sign(env, `m.${id}.${exp}`)}`;
}

// 返回当前登录的、已通过审核的会员；没有则 null
export async function getMember(request, env) {
  if (!env.SESSION_SECRET) return null;
  // 网页用 Cookie，手机 App 用 Authorization: Bearer <token>（同一个令牌）
  const auth = (request.headers.get("Authorization") || "").match(/^Bearer\s+(\d+\.\d+\.[0-9a-f]+)$/);
  const m = auth ? ("zm=" + auth[1]).match(/zm=(\d+)\.(\d+)\.([0-9a-f]+)/) : (request.headers.get("Cookie") || "").match(/(?:^|;\s*)zm=(\d+)\.(\d+)\.([0-9a-f]+)/);
  if (!m || Number(m[2]) < Date.now()) return null;
  if (!timingEqual(await sign(env, `m.${m[1]}.${m[2]}`), m[3])) return null;
  const row = await env.DB.prepare("SELECT id,email,name,status,person_id FROM members WHERE id=?").bind(+m[1]).first();
  return row && row.status === "active" ? row : null;
}

// 管理员或已审核会员
export async function isPrivileged(request, env) {
  return (await checkSession(request, env)) || !!(await getMember(request, env));
}

// 在世或未知的人：生日和照片只给会员看
export function isRestricted(x) {
  if (!x) return true;
  if (x.privacy === "public") return false;
  if (x.privacy === "members") return true;
  if (x.dsolar || x.dlunar) return false;
  const y = parseInt(x.bsolar, 10);
  if (y && y < 1920) return false;
  return true;
}

export const DATE_RX = /^\d{4}(-\d{1,2}(-\d{1,2})?)?$/;
export const LUNAR_RX = /^\d{1,2}-\d{1,2}$/;
export function cleanExtra(b) {
  const o = {};
  const take = (k, rx, max) => {
    if (b[k] === undefined) return;
    const v = String(b[k]).trim().slice(0, max);
    if (v && rx && !rx.test(v)) throw new Error(`${k} 格式不对`);
    o[k] = v;
  };
  take("bsolar", DATE_RX, 10); take("dsolar", DATE_RX, 10);
  take("blunar", LUNAR_RX, 5); take("dlunar", LUNAR_RX, 5);
  take("burial", null, 120);
  take("bgeo", /^-?\d{1,2}(\.\d+)?,\s*-?\d{1,3}(\.\d+)?$/, 40);
  if (b.bhour !== undefined) { const v = String(b.bhour).trim(); if (v && !/^[子丑寅卯辰巳午未申酉戌亥]$/.test(v)) throw new Error("bhour 格式不对"); o.bhour = v; }
  take("bazi", /^[甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥]( [甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥]){2,3}$/, 20);
  if (b.privacy !== undefined) { if (!["", "public", "members"].includes(b.privacy)) throw new Error("privacy 不对"); o.privacy = b.privacy; }
  return o;
}

export async function saveExtra(env, personId, o) {
  const cur = (await env.DB.prepare("SELECT * FROM person_extra WHERE person_id=?").bind(personId).first()) || {};
  const m = { bsolar: "", blunar: "", dsolar: "", dlunar: "", burial: "", photo: 0, privacy: "", bhour: "", bazi: "", bgeo: "", ...cur, ...o };
  await env.DB.prepare("INSERT OR REPLACE INTO person_extra(person_id,bsolar,blunar,dsolar,dlunar,burial,photo,privacy,updated_at,bhour,bazi,bgeo) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(personId, m.bsolar, m.blunar, m.dsolar, m.dlunar, m.burial, m.photo, m.privacy, new Date().toISOString(), m.bhour || "", m.bazi || "", m.bgeo || "").run();
}
