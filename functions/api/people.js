import { getSnapshot } from "../_lib.js";

// 公开接口：全部人物。边缘缓存 60 秒，数据库只在“有改动且超过 60 秒”时才重新整理一次。
export async function onRequestGet({ request, env, waitUntil }) {
  const cache = caches.default;
  const key = new Request(new URL("/api/people", request.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try { body = await getSnapshot(env, false); } catch (e) { return new Response('ERR ' + (e && e.message) + ' ' + (e && e.stack || '').slice(0, 600), { status: 500 }); }
  const res = new Response(body, {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
  waitUntil?.(cache.put(key, res.clone()));
  return res;
}
