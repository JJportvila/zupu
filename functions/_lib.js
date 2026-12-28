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
];

const CHUNK = 600;

export async function markDirty(env) {
  await env.DB.prepare("INSERT OR REPLACE INTO snapshot(k,v) VALUES('dirty','1')").run();
}

export async function rebuildSnapshot(env) {
  const { results } = await env.DB.prepare("SELECT * FROM persons ORDER BY id").all();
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
  if (none || (m.dirty === "1" && (force || age > 60000))) await rebuildSnapshot(env);
  const { results } = await env.DB.prepare("SELECT v FROM snapshot WHERE k LIKE 'people:%' ORDER BY k").all();
  return "[" + results.map((r) => r.v).filter(Boolean).join(",") + "]";
}

export async function getSettings(env) {
  const { results } = await env.DB.prepare("SELECT key,value FROM settings").all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}
