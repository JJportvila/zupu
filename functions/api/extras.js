import { json, isPrivileged, isRestricted } from "../_lib.js";

// 公开：纪念日 / 葬地等补充资料。受限的人（在世或不明）对非会员只告诉“有隐藏信息”。
export async function onRequestGet({ request, env }) {
  const priv = await isPrivileged(request, env);
  const { results } = await env.DB.prepare("SELECT * FROM person_extra").all();
  const out = {};
  for (const x of results) {
    const restricted = isRestricted(x);
    if (restricted && !priv) {
      out[x.person_id] = { r: 1 };
      continue;
    }
    const o = { bs: x.bsolar, bl: x.blunar, ds: x.dsolar, dl: x.dlunar, bu: x.burial, ph: x.photo ? 1 : 0, bh: x.bhour || "", bz: x.bazi || "", bg: x.bgeo || "" };
    if (restricted) o.r = 2; // 仅会员可见
    out[x.person_id] = o;
  }
  return json({ ok: true, member: priv, extras: out }, 200, { "Cache-Control": "private, no-store" });
}
