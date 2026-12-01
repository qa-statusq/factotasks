import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid } from "@/lib/validate";
import { parseLinkedInUrl, fetchLinkedInPhoto, PhotoError } from "@/lib/linkedin-photo";

export const dynamic = "force-dynamic";

/** "\x89504e47…" (how PostgREST returns bytea) → bytes. */
function fromHex(v: unknown): Uint8Array | null {
  if (typeof v !== "string" || !v.startsWith("\\x")) return null;
  const hex = v.slice(2);
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
const toHex = (b: Uint8Array) => "\\x" + Buffer.from(b).toString("hex");

/** A teammate's stored profile photo (any signed-in user — the photo shows wherever their avatar does).
 * The URL carries ?v=<avatar_v>, so a new photo is a new URL and this one can be cached for good. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  const { id } = await params;
  if (!isUuid(id)) return fail("Not found", 404);
  const { data, error } = await getSupabase().from("user_avatars").select("bytes, mime").eq("user_id", id).maybeSingle();
  if (error) return serverError(error);
  const bytes = data ? fromHex(data.bytes) : null;
  if (!data || !bytes?.length) return new NextResponse(null, { status: 404, headers: { "cache-control": "private, no-store" } });
  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "content-type": String(data.mime),
      "content-length": String(bytes.length),
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
    },
  });
}

/** Admin: set the photo from a LinkedIn profile URL (or the photo's image address). */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  if (me.role !== "admin") return fail("Admin access required", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("User not found", 404);
  const b = await readJsonObject(req);
  const src = parseLinkedInUrl(b.url);
  if (!src) return fail("Enter a LinkedIn profile URL, like linkedin.com/in/name");

  const sb = getSupabase();
  const { data: target, error: readErr } = await sb.from("users").select("first_name, last_name, email").eq("id", id).maybeSingle();
  if (readErr) return serverError(readErr);
  if (!target) return fail("User not found", 404);

  let photo: Awaited<ReturnType<typeof fetchLinkedInPhoto>>;
  try {
    photo = await fetchLinkedInPhoto(src);
  } catch (e) {
    if (e instanceof PhotoError) return fail(e.message, 422);
    throw e;
  }

  const { error: upErr } = await sb.from("user_avatars").upsert({ user_id: id, bytes: toHex(photo.bytes), mime: photo.mime, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (upErr) return serverError(upErr);
  const avatar_v = Date.now();
  const { error: uErr } = await sb.from("users").update({ linkedin_url: src.url, avatar_v }).eq("id", id);
  if (uErr) return serverError(uErr);

  after(() => logActivity({ action: "user.update", entityType: "user", entityId: id, summary: `Set the profile photo of ${[target.first_name, target.last_name].filter(Boolean).join(" ") || target.email} from LinkedIn` }));
  return ok({ avatar_v, linkedin_url: src.url });
}

/** Admin: remove the photo and the URL (back to initials). */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  if (me.role !== "admin") return fail("Admin access required", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("User not found", 404);
  const sb = getSupabase();
  const [del, upd] = await Promise.all([sb.from("user_avatars").delete().eq("user_id", id), sb.from("users").update({ linkedin_url: null, avatar_v: null }).eq("id", id).select("first_name, last_name, email").maybeSingle()]);
  if (del.error) return serverError(del.error);
  if (upd.error) return serverError(upd.error);
  if (!upd.data) return fail("User not found", 404);
  const t = upd.data;
  after(() => logActivity({ action: "user.update", entityType: "user", entityId: id, summary: `Removed the profile photo of ${[t.first_name, t.last_name].filter(Boolean).join(" ") || t.email}` }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PUT = withErrors(handlePUT);
export const DELETE = withErrors(handleDELETE);
