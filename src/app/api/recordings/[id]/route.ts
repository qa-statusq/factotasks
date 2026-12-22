import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, memberJson, storageFail, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanLine, isUuid } from "@/lib/validate";
import { renameFile, deleteFile, unshareFile } from "@/lib/google-drive";
import { loadRecording, loadShares, canManage, publicRecording, recordingFileName } from "@/lib/recordings";
import { canAccessRecording, canKeepUploading } from "@/lib/series-access";
import { clipFilesOf } from "@/lib/clips";

export const dynamic = "force-dynamic";

/** One recording with who it has been shared with. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec || !(await canAccessRecording(u, rec.meeting))) return fail("Recording not found", 404);
  const shares = canManage(u) ? await loadShares(id) : [];
  return memberJson(u, { recording: { ...publicRecording(rec), shares }, can_manage: canManage(u) });
}

/** Rename: { name } (the Drive file follows). Admins or the recorder. { keep } (065): admins. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec) return fail("Recording not found", 404);
  if (!canManage(u)) return fail("Only an admin or the person who recorded can rename it", 403);
  const b = await readJsonObject(req);
  // (065) Keep: never removed by the storage cleanup (admins). Keeping also withdraws a notice.
  if ("keep" in b) {
    if (u.role !== "admin") return fail("Only an admin can keep a recording", 403);
    if (typeof b.keep !== "boolean") return fail("Invalid value");
    if (rec.status === "ready" && !rec.drive_file_id) return fail("This video was already removed", 409);
    const { data, error } = await getSupabase().from("meeting_recordings").update(b.keep ? { keep: true, cleanup_warned_at: null } : { keep: false }).eq("id", id).is("video_removed_at", null).select("id");
    if (error) return /keep|column/i.test(error.message) ? fail("Run database migration 065 first", 409) : serverError(error);
    if (!data?.length) return fail("This video was already removed", 409);
    after(() => logActivity({ action: "recording.keep", entityType: "recording", entityId: id, summary: `${b.keep ? "Kept" : "Stopped keeping"} the recording “${rec.meeting?.title ?? "Meeting"} — ${rec.name}”${b.keep ? " (the storage cleanup never removes it)" : ""}` }));
    return ok({ keep: b.keep });
  }
  const base = cleanLine(b.name, 120).replace(/\.(webm|weba|mp4|m4a|mkv|ogg)$/i, "");
  if (!base) return fail("Give the recording a name");
  const ext = rec.name.match(/\.(webm|weba|mp4|m4a|mkv|ogg)$/i)?.[0] ?? ".webm";
  const name = recordingFileName(rec.meeting?.title, base, ext);
  if (rec.drive_file_id) {
    try {
      await renameFile(rec.drive_file_id, name);
    } catch (e) {
      return storageFail(e, "Couldn't rename the recording");
    }
  }
  const { error } = await getSupabase().from("meeting_recordings").update({ name }).eq("id", id);
  if (error) return serverError(error);
  return ok({ name });
}

/** Remove: the Drive file is deleted for good (not binned), the row disappears. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec) return fail("Recording not found", 404);
  // An admin deletes any recording; the person recording may discard their own one while it is still open.
  if (!canManage(u) && !(rec.status !== "ready" && (await canKeepUploading(u, rec)))) return fail("Only an admin can delete a recording", 403);
  if (rec.drive_file_id) {
    try {
      // Shares first, so nobody keeps access even if the delete falls back to the bin.
      const { data: shares } = await getSupabase().from("recording_shares").select("permission_id").eq("recording_id", id);
      const fileId = rec.drive_file_id;
      await Promise.all((shares ?? []).filter((s) => s.permission_id).map((s) => unshareFile(fileId, s.permission_id as string).catch(() => undefined)));
      await deleteFile(rec.drive_file_id);
    } catch (e) {
      return storageFail(e, "Couldn't delete the recording");
    }
  }
  // (071) Its public clips go with it: the rows cascade, their files are removed after.
  const clipFiles = await clipFilesOf([id]);
  const { error } = await getSupabase().from("meeting_recordings").delete().eq("id", id);
  if (error) return serverError(error);
  if (clipFiles.length) after(() => Promise.all(clipFiles.map((f) => deleteFile(f).catch((e) => console.error("[storage] clip:", e)))));
  after(() => logActivity({ action: "meeting.record", entityType: "meeting", entityId: rec.meeting_id, summary: `Recording deleted: “${rec.name}”` }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
