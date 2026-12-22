import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanLine, cleanText, isUniqueViolation, isUuid, parseUuidList } from "@/lib/validate";
import { LIMITS } from "@/lib/domain";
import { getSettings } from "@/lib/settings";
import { loadMeeting, normalizeScope } from "@/lib/meetings";
import { splitMeetingPack, type SplittablePack } from "@/lib/meeting-split";
import { NO_APPS_ID, isNoApps } from "@/lib/meeting-agenda";
import { deleteFile } from "@/lib/google-drive";
import { canAccessMeeting, closeOverdueMeetings } from "@/lib/series-access";
import { clipFilesOfMeeting } from "@/lib/clips";

export const dynamic = "force-dynamic";

/** The whole MOM in one call (meeting_pack RPC) + workspace name for the deck. Admins, and the people of its series. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  await closeOverdueMeetings();
  const cur = await loadMeeting(id);
  if (!cur) return fail("Meeting not found", 404);
  if (!(await canAccessMeeting(u, cur))) return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
  // A member's view (their tasks, their apps' releases, no workload, no approvals) is built in SQL.
  const [{ data, error }, settings] = await Promise.all([getSupabase().rpc("meeting_pack", { p_meeting: id, ...(u.role === "admin" ? {} : { p_user: u.uid }) }), getSettings()]);
  if (error) return serverError(error);
  const raw = data as (Record<string, unknown> & { meeting?: { id?: string } }) | null;
  if (!raw?.meeting?.id) return fail("Meeting not found", 404);
  // This meeting's own tasks vs the covered apps' other tasks (shown apart, not counted).
  const pack = (await splitMeetingPack(raw as unknown as SplittablePack)) as unknown as Record<string, unknown>;
  // A member's pack lists only apps they belong to; the "no apps" marker isn't one, so put it back.
  if (u.role !== "admin" && isNoApps(cur.app_ids as string[] | null)) (pack.meeting as Record<string, unknown>).app_ids = [NO_APPS_ID];
  // (038) A one-time meeting's own people (admins edit them on the meeting page).
  if (!cur.series_id && u.role === "admin") {
    const [{ data: mem }, eds] = await Promise.all([
      getSupabase().from("meeting_members").select("user_id").eq("meeting_id", id),
      getSupabase().from("meetings").select("mom_editor_ids").eq("id", id).maybeSingle(),
    ]);
    (pack.meeting as Record<string, unknown>).member_ids = (mem ?? []).map((r) => r.user_id as string);
    // (041) Allowed to fail: before migration 041 there is no such column.
    (pack.meeting as Record<string, unknown>).mom_editor_ids = eds.error ? [] : (((eds.data as { mom_editor_ids?: string[] } | null)?.mom_editor_ids) ?? []);
  }
  return memberJson(u, { ...pack, workspace_name: settings.workspace_name });
}

/** Edit title / time / general minutes, close or reopen (admin). The people of
 * the meeting's series may edit the agenda & remarks text (`notes`) only. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  const cur = await loadMeeting(id);
  if (!cur) return fail("Meeting not found", 404);
  const b = await readJsonObject(req);
  if (u.role !== "admin") {
    const onlyNotes = Object.keys(b).length > 0 && Object.keys(b).every((k) => k === "notes");
    if (!onlyNotes || !(await canAccessMeeting(u, cur))) return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
    if (cur.status === "finalized") return fail("This meeting is closed", 403);
  }
  const patch: Record<string, unknown> = {};
  const changes: string[] = [];
  if ("title" in b) {
    const t = cleanLine(b.title, LIMITS.meetingTitle);
    if (!t) return fail("Title can't be empty");
    patch.title = t;
    changes.push("title");
  }
  if ("held_at" in b) {
    const t = Date.parse(String(b.held_at));
    if (Number.isNaN(t)) return fail("Meeting time must be a valid date");
    patch.held_at = new Date(t).toISOString();
    changes.push("time");
  }
  if ("notes" in b) {
    patch.notes = cleanText(b.notes, LIMITS.meetingNotes) || null;
    changes.push("minutes");
  }
  if ("series_id" in b) {
    if (!isUuid(b.series_id)) return fail("Pick a series");
    const { data: s } = await getSupabase().from("meeting_series").select("id").eq("id", b.series_id).maybeSingle();
    if (!s) return fail("Series not found", 404);
    patch.series_id = b.series_id;
    changes.push("series");
  }
  if ("app_ids" in b) {
    const ids = parseUuidList(b.app_ids, 50);
    if (ids === null) return fail("Invalid app list");
    patch.app_ids = normalizeScope(ids);
    changes.push("scope");
  }
  // (038) The people of a one-time meeting: { member_ids } replaces the list (members only; admins see every meeting).
  let memberChange: { add: string[]; drop: string[] } | null = null;
  let finalPeople: Set<string> | null = null;
  if ("member_ids" in b) {
    if (cur.series_id) return fail("People of a series meeting are set on the series");
    const wanted = parseUuidList(b.member_ids, 100);
    if (wanted === null) return fail("Invalid people list");
    const sb = getSupabase();
    const [{ data: ok }, { data: now }] = await Promise.all([
      wanted.length ? sb.from("users").select("id").in("id", wanted).eq("role", "member") : Promise.resolve({ data: [] as { id: string }[] }),
      sb.from("meeting_members").select("user_id").eq("meeting_id", id),
    ]);
    const next = new Set((ok ?? []).map((r) => r.id as string));
    const was = new Set((now ?? []).map((r) => r.user_id as string));
    memberChange = { add: [...next].filter((x) => !was.has(x)), drop: [...was].filter((x) => !next.has(x)) };
    if (memberChange.add.length || memberChange.drop.length) changes.push("people");
    finalPeople = next;
  }
  // (041) Who may edit and finalize a one-time meeting's MOM draft — its own people only.
  if ("mom_editor_ids" in b) {
    if (cur.series_id) return fail("Who edits the MOM of a series meeting is set on the series");
    const eds = parseUuidList(b.mom_editor_ids, 100);
    if (eds === null) return fail("Invalid MOM editor list");
    if (!finalPeople) {
      const { data: now } = await getSupabase().from("meeting_members").select("user_id").eq("meeting_id", id);
      finalPeople = new Set((now ?? []).map((r) => r.user_id as string));
    }
    const people = finalPeople;
    patch.mom_editor_ids = eds.filter((x) => people.has(x));
    changes.push("MOM editors");
  }
  if ("auto_close" in b) {
    patch.auto_close = b.auto_close === null ? null : b.auto_close === true;
    changes.push("closing");
  }
  if (b.status === "finalized" && cur.status !== "finalized") {
    // Closed again after a reopen: the FIRST close stays the meeting's end, so work done in
    // between (and its scope) is never pulled into it — the next meeting keeps it.
    const firstClose = (cur as { finalized_at?: string | null }).finalized_at ?? null;
    patch.status = "finalized";
    patch.finalized_at = firstClose ?? new Date().toISOString();
    changes.push("closed");
    // Closing freezes the scope the meeting was run with (while open it follows its series).
    const sid = (patch.series_id as string | undefined) ?? (cur as { series_id?: string | null }).series_id ?? null;
    if (sid && !firstClose && !("app_ids" in patch)) {
      const { data: ser } = await getSupabase().from("meeting_series").select("app_ids").eq("id", sid).maybeSingle();
      if (ser) patch.app_ids = ser.app_ids ?? [];
    }
  } else if (b.status === "open" && cur.status !== "open") {
    const sid = ((patch.series_id as string | undefined) ?? (cur as { series_id?: string | null }).series_id ?? null) as string | null;
    if (sid) {
      const { data: other } = await getSupabase().from("meetings").select("id, title").eq("series_id", sid).eq("status", "open").neq("id", id).limit(1).maybeSingle();
      if (other) return fail(`Only one meeting of a series can be open at a time — close “${other.title}” first, then reopen this one.`, 409);
    }
    // finalized_at (the first close) is kept: it still ends this meeting's window and starts the next
    // one's, so reopening (to add a file or a note) never moves tasks between meetings. The
    // after-meeting task check is kept for the same reason — the list doesn't change.
    patch.status = "open";
    // Reopened by hand = stays open until closed by hand; otherwise the sweep would close it again at once.
    if (!("auto_close" in patch)) patch.auto_close = false;
    changes.push("reopened");
  }
  if (memberChange) {
    const sb = getSupabase();
    if (memberChange.add.length) {
      const { error: e } = await sb.from("meeting_members").upsert(memberChange.add.map((user_id) => ({ meeting_id: id, user_id, added_by: u.uid })), { onConflict: "meeting_id,user_id", ignoreDuplicates: true });
      if (e) return serverError(e);
    }
    if (memberChange.drop.length) {
      const { error: e } = await sb.from("meeting_members").delete().eq("meeting_id", id).in("user_id", memberChange.drop);
      if (e) return serverError(e);
    }
    if (!Object.keys(patch).length) {
      if (changes.length) after(() => logActivity({ action: "meeting.update", entityType: "meeting", entityId: id, summary: `Updated meeting “${cur.title}” (${changes.join(", ")})` }));
      return ok();
    }
  }
  // Asking for the state the meeting is already in is not an error (a retried request, two admins).
  if (!Object.keys(patch).length) return typeof b.status === "string" && b.status === cur.status ? ok({ unchanged: true }) : fail("Nothing to update");
  const { error } = await getSupabase().from("meetings").update(patch).eq("id", id);
  if (error) {
    // Two admins at the same moment: the other meeting was reopened in between.
    if (isUniqueViolation(error)) return fail("Another meeting of this series is open — close it first, then reopen this one.", 409);
    return serverError(error);
  }
  after(() => logActivity({ action: "meeting.update", entityType: "meeting", entityId: id, summary: `Updated meeting “${(patch.title as string) || cur.title}” (${changes.join(", ")})` }));
  return ok();
}

async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
  const { id } = await params;
  if (!isUuid(id)) return fail("Meeting not found", 404);
  // The meeting row goes FIRST (files, recordings and notes cascade); the stored files are removed
  // only once that succeeded, after the response — a failed delete never leaves a meeting whose
  // recordings are already gone.
  const sb = getSupabase();
  const [files, recs, clipFiles] = await Promise.all([
    sb.from("meeting_attachments").select("drive_file_id, preview_file_id").eq("meeting_id", id),
    sb.from("meeting_recordings").select("drive_file_id").eq("meeting_id", id),
    clipFilesOfMeeting(id),
  ]);
  if (files.error || recs.error) return serverError((files.error ?? recs.error)!);
  const fileRows = (files.data ?? []) as { drive_file_id: string | null; preview_file_id: string | null }[];
  const driveIds = [...fileRows.flatMap((f) => [f.drive_file_id, f.preview_file_id]), ...((recs.data ?? []) as { drive_file_id: string | null }[]).map((f) => f.drive_file_id), ...clipFiles].filter((x): x is string => !!x);
  // One round trip: delete and read back the title for the activity log.
  const { data: gone, error } = await sb.from("meetings").delete().eq("id", id).select("title").maybeSingle();
  if (error) return serverError(error);
  if (!gone) return fail("Meeting not found", 404);
  after(async () => {
    for (let i = 0; i < driveIds.length; i += 4) await Promise.all(driveIds.slice(i, i + 4).map((f) => deleteFile(f).catch(() => undefined)));
  });
  after(() => logActivity({ action: "meeting.delete", entityType: "meeting", entityId: id, summary: `Deleted meeting “${gone.title}”` }));
  return ok();
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
