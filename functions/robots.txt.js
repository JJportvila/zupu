import { getSettings } from "./_lib.js";

export async function onRequestGet({ env }) {
  const s = await getSettings(env);
  const body = s.noindex === "1" ? "User-agent: *\nDisallow: /\n" : "User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\n";
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=60" } });
}
