import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, serverError, readCappedBody, storageFail, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { cleanFileName, extFor, resolveMime } from "@/lib/attachments";
import { driveConfigured, ensureFolder, uploadBytes, deleteFile } from "@/lib/google-drive";
import { serveDriveFile } from "@/lib/serve-file";
import { canAccessSeries } from "@/lib/series-access";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** (046) Series banners live in their own folder on the team's Shared Drive. */
const BANNER_FOLDER = "Series banners";
const MAX_BYTES = 5 * 1024 * 1024;
const BANNER_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

async function load(id: string) {
  const { data, error } = await getSupabase().from("meeting_series").select("id, name, banner_file_id, banner_mime, banner_size, banner_at").eq("id", id).maybeSingle();
  if (error) throw error;
  return data as { id: string; name: string; banner_file_id: string | null; banner_mime: string | null; banner_size: number | null; banner_at: string | null } | null;
}

/** The banner image, for anyone who can see the series' meetings. `?v=` (banner_at) makes it cacheable for good. */
async function handleGET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Not found", 404);
  if (!(await canAccessSeries(u, id))) return fail("Not found", 404);
  const s = await load(id);
  if (!s?.banner_file_id || !s.banner_mime) return fail("Not found", 404);
  return serveDriveFile(req.headers.get("range"), {
    fileId: s.banner_file_id,
    size: Number(s.banner_size ?? 0),
    mime: s.banner_mime,
    name: `banner.${extFor(s.banner_mime, "banner")}`,
    cacheControl: req.nextUrl.searchParams.get("v") ? "private, max-age=31536000, immutable" : "private, no-cache",
    extra: { "x-content-type-options": "nosniff" },
    ifNoneMatch: req.headers.get("if-none-match"),
  });
}

/** Upload or replace the banner (admins). Multipart field `file`: PNG, JPEG or WebP, up to 5 MB. */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Only an admin can change a series banner", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("Series not found", 404);
  if (!driveConfigured()) return fail("File storage isn't set up on this server yet", 400);
  if (Number(req.headers.get("content-length") || 0) > MAX_BYTES + 64 * 1024) return fail("The banner must be under 5 MB", 413);
  const [limited, s, raw] = await Promise.all([rateLimited(u.uid, "upload", 40, 60), load(id), readCappedBody(req, MAX_BYTES + 64 * 1024)]);
  if (limited) return limited;
  if (!s) return fail("Series not found", 404);
  if (!raw) return fail("The banner must be under 5 MB", 413);
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": req.headers.get("content-type") || "" } }).formData();
  } catch {
    return fail("Send the image as multipart/form-data");
  }
  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) return fail("No image received");
  if (file.size > MAX_BYTES) return fail("The banner must be under 5 MB", 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = cleanFileName((file as File).name || "banner.png");
  const mime = resolveMime(bytes, name, file.type || null);
  if (!mime || !BANNER_TYPES.has(mime)) return fail("Use a PNG, JPG or WebP image");

  let fileId: string;
  try {
    const folder = await ensureFolder(BANNER_FOLDER);
    fileId = await uploadBytes(`${s.name} — banner.${extFor(mime, name)}`, mime, bytes, folder);
  } catch (e) {
    return storageFail(e, "Couldn't store the banner");
  }
  const at = new Date().toISOString();
  const { error } = await getSupabase().from("meeting_series").update({ banner_file_id: fileId, banner_mime: mime, banner_size: bytes.length, banner_at: at }).eq("id", id);
  if (error) {
    after(() => deleteFile(fileId).catch(() => undefined)); // not recorded: don't leave it behind
    return serverError(error);
  }
  const old = s.banner_file_id;
  after(async () => {
    if (old) await deleteFile(old).catch((e) => console.error("[banner] old file not deleted:", e));
    await logActivity({ action: "meeting.series.banner", entityType: "meeting_series", entityId: id, summary: `${old ? "Replaced" : "Added"} the banner of “${s.name}”` });
  });
  return NextResponse.json({ banner_at: at });
}

/** Remove the banner (admins): the series falls back to the default banner. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Only an admin can change a series banner", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("Series not found", 404);
  const s = await load(id);
  if (!s) return fail("Series not found", 404);
  if (!s.banner_file_id) return ok();
  const { error } = await getSupabase().from("meeting_series").update({ banner_file_id: null, banner_mime: null, banner_size: null, banner_at: null }).eq("id", id);
  if (error) return serverError(error);
  const old = s.banner_file_id;
  after(async () => {
    await deleteFile(old).catch((e) => console.error("[banner] file not deleted:", e));
    await logActivity({ action: "meeting.series.banner", entityType: "meeting_series", entityId: id, summary: `Removed the banner of “${s.name}”` });
  });
  return ok();
}

export const GET = withErrors(handleGET);
export const PUT = withErrors(handlePUT);
export const DELETE = withErrors(handleDELETE);
