import { json, getSettings } from "../_lib.js";

// 公开接口：后台人工校对的页面文字 + 站点设置（报错邮箱）
export async function onRequestGet({ env }) {
  const { results } = await env.DB.prepare("SELECT page,text FROM page_edits").all();
  const edits = {};
  for (const r of results) edits[r.page] = r.text;
  const pics = {};
  try {
    const { results: pr } = await env.DB.prepare("SELECT page,boxes FROM page_pics").all();
    for (const r of pr) pics[r.page] = JSON.parse(r.boxes);
  } catch (e) {}
  const s = await getSettings(env);
  return json({ edits, pics, reportEmail: s.reportEmail || "", noindex: s.noindex === "1" }, 200, {
    "Cache-Control": "public, max-age=30",
  });
}
