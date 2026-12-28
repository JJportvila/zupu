import { isPrivileged, isRestricted } from "../../_lib.js";

export async function onRequestGet({ request, env, params }) {
  const id = parseInt(params.id, 10);
  if (!id) return new Response("not found", { status: 404 });
  const x = await env.DB.prepare("SELECT * FROM person_extra WHERE person_id=?").bind(id).first();
  if (!x || !x.photo) return new Response("not found", { status: 404 });
  if (isRestricted(x) && !(await isPrivileged(request, env))) return new Response("仅会员可见", { status: 403 });
  const o = await env.PH.get(`p/${id}.jpg`);
  if (!o) return new Response("not found", { status: 404 });
  return new Response(o.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" } });
}
