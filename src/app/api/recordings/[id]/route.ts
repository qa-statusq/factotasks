import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, memberJson, storageFail, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanLine, isUuid } from "@/lib/validate";
import { renameFile, deleteFile, unshareFile } from "@/lib/google-drive";
import { loadRecording, loadShares, canManage, publicRecording, recordingFileName } from "@/lib/recordings";
import { canAccessRecording, canKeepUploading } from "@/lib/series-access";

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

/** Rename: { name } (the Drive file follows). Admins or the recorder. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Recording not found", 404);
  const rec = await loadRecording(id);
  if (!rec) return fail("Recording not found", 404);
  if (!canManage(u)) return fail("Only an admin or the person who recorded can rename it", 403);
  const b = await readJsonObject(req);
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
  const { error } = await getSupabase().from("meeting_recordings").delete().eq("id", id);
  if (error) return serverError(error);
  after(() => logActivity({ action: "meeting.record", entityType: "meeting", entityId: rec.meeting_id, summary: `Recording deleted: “${rec.name}”` }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
