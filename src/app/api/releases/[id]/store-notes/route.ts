import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser, meetingsOnlyBlocked } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { cleanText, isUuid } from "@/lib/validate";
import { canManageApp } from "@/lib/releases";
import { canSeeApp } from "@/lib/visibility";
import { rateLimited } from "@/lib/rate-limit";
import { geminiConfigured } from "@/lib/gemini";
import { embedded } from "@/lib/users";
import { STORE_NOTES_MAX, doneTasksOf, notesLabel, readStoreNotes, saveStoreNotes, writeNotes } from "@/lib/release-notes";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NOT_SET_UP = "Release notes aren't set up on the server yet";

/** The release (app + platform + version) when this person may see it; a 404 response otherwise. */
async function loadRelease(u: Awaited<ReturnType<typeof requireAccessUser>>, id: string) {
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  if (!isUuid(id)) return fail("Release not found", 404);
  const { data, error } = await getSupabase().from("releases").select("id, app_id, platform, version_name, app:apps(name)").eq("id", id).maybeSingle();
  if (error) return serverError(error);
  if (!data || !(await canSeeApp(u, data.app_id as string))) return fail("Release not found", 404);
  return { id: data.id as string, app_id: data.app_id as string, platform: data.platform as "android" | "ios", version_name: data.version_name as string, app_name: embedded<{ name: string }>(data.app)?.name ?? "" };
}

/** The version's "What's new" notes: { notes, updated_at, setup, ai, can_edit }. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const rel = await loadRelease(u, (await params).id);
  if (rel instanceof NextResponse) return rel;
  const saved = await readStoreNotes(rel.id);
  const label = await notesLabel(saved);
  return ok({ notes: saved?.notes ?? null, updated_at: saved?.updated_at ?? null, setup: saved !== null, ai: geminiConfigured(), ai_written: label.ai, reviewed_by: label.reviewedBy, can_edit: await canManageApp(u, rel.app_id) });
}

/** Generate (or regenerate) from the version's done tasks and save. Admins and the app's members. */
async function handlePOST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const rel = await loadRelease(u, (await params).id);
  if (rel instanceof NextResponse) return rel;
  if (!(await canManageApp(u, rel.app_id))) return fail("Only members of this app can write its release notes", 403);
  const limited = await rateLimited(u.uid, "release-notes", 20, 600);
  if (limited) return limited;
  if ((await readStoreNotes(rel.id)) === null) return fail(NOT_SET_UP, 503);
  const tasks = await doneTasksOf(rel.id);
  if (!tasks.length) return fail("No done tasks in this version yet — finish or link some first");
  const { notes, ai } = await writeNotes(rel.app_name, rel.platform, tasks);
  if (!notes) return fail("Couldn't write notes from these tasks");
  const { saved, updated_at } = await saveStoreNotes(rel.id, notes, u.uid, ai);
  if (!saved) return fail(NOT_SET_UP, 503);
  return ok({ notes, updated_at, ai, ai_written: ai, reviewed_by: null, tasks: tasks.length });
}

/** Edit by hand. Body: { notes } (empty clears them). */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const blocked = meetingsOnlyBlocked(u);
  if (blocked) return blocked;
  const rel = await loadRelease(u, (await params).id);
  if (rel instanceof NextResponse) return rel;
  if (!(await canManageApp(u, rel.app_id))) return fail("Only members of this app can edit its release notes", 403);
  const b = await readJsonObject(req);
  if (typeof b.notes !== "string" && b.notes !== null) return fail("Write the notes first");
  const notes = cleanText(b.notes, STORE_NOTES_MAX) || null;
  const { saved, updated_at } = await saveStoreNotes(rel.id, notes, u.uid);
  if (!saved) return fail(NOT_SET_UP, 503);
  const label = await notesLabel({ notes, ai: false, by: u.uid });
  return ok({ notes, updated_at, ai_written: false, reviewed_by: label.reviewedBy });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
export const PATCH = withErrors(handlePATCH);
