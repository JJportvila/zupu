import { getSettings } from "./_lib.js";

// 首页：按后台“noindex”开关加上 X-Robots-Tag 响应头
export async function onRequestGet({ request, env }) {
  const res = await env.ASSETS.fetch(request);
  let noindex = false;
  try { noindex = (await getSettings(env)).noindex === "1"; } catch (e) {}
  const h = new Response(res.body, res);
  h.headers.set("X-Robots-Tag", noindex ? "noindex, nofollow" : "all");
  return h;
}
