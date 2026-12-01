import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanLine, cleanText, isUuid, parseUuidList } from "@/lib/validate";
import { LIMITS } from "@/lib/domain";
import { MEETING_SELECT, SERIES_SELECT, shapeMeeting, shapeSeries, defaultTitle, ensureDefaultSeries, scopeForMember, normalizeScope } from "@/lib/meetings";
import { closeOverdueMeetings, memberSeriesIds, memberMeetingIds } from "@/lib/series-access";
import { NO_APPS_ID } from "@/lib/meeting-agenda";
import { visibleAppIds } from "@/lib/visibility";

export const dynamic = "force-dynamic";

/** Meetings, newest first: every one for admins; for members, those of their series and the one-time meetings they were added to. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  await closeOverdueMeetings();
  const sb = getSupabase();
  let data: unknown[] | null;
  let error: unknown;
  if (u.role === "admin") {
    ({ data, error } = await sb.from("meetings").select(MEETING_SELECT).order("held_at", { ascending: false }).limit(200));
  } else {
    // A member: their series' meetings and their one-time meetings, worked out in SQL (member_meetings,
    // 040) — the request stays the same size however many meetings they have been part of.
    const [list, inSeries, inOneTime] = await Promise.all([
      sb.rpc("member_meetings", { p_user: u.uid }).select(MEETING_SELECT).order("held_at", { ascending: false }).limit(200),
      sb.from("meeting_series_members").select("series_id", { count: "exact", head: true }).eq("user_id", u.uid),
      sb.from("meeting_members").select("meeting_id", { count: "exact", head: true }).eq("user_id", u.uid),
    ]);
    // (037) A meetings-only member not yet added to any meeting sees an empty list, not an error.
    if (!list.error && !(inSeries.count ?? 0) && !(inOneTime.count ?? 0)) return u.meetingsOnly ? memberJson(u, { meetings: [] }) : NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
    ({ data, error } = list as unknown as { data: unknown[] | null; error: unknown });
    if (error) {
      // member_meetings not there yet (code deployed before migration 040): the id-list query.
      const [mine, oneTime] = await Promise.all([memberSeriesIds(u.uid), memberMeetingIds(u.uid)]);
      const parts = [mine.length ? `series_id.in.(${mine.join(",")})` : "", oneTime.length ? `id.in.(${oneTime.join(",")})` : ""].filter(Boolean);
      ({ data, error } = parts.length ? await sb.from("meetings").select(MEETING_SELECT).or(parts.join(",")).order("held_at", { ascending: false }).limit(200) : { data: [], error: null });
    }
  }
  if (error) return serverError(error);
  // A member's copy names only the apps they may see (the label still knows the meeting is limited).
  const allowed = await visibleAppIds(u);
  const meetings = ((data as unknown as Record<string, unknown>[]) || []).map(shapeMeeting).map((m) => scopeForMember({ ...m, app_ids: m.app_ids ?? [] }, allowed));
  return memberJson(u, { meetings });
}

/** Create a meeting (admin). Body: { series_id?, held_at?, title?, force? }.
 * held_at is when the team actually meets (defaults to now). The title is the
 * series name plus the date unless given; the scope is the series' scope.
 * (038) { one_time: true, title?, held_at?, app_ids?, member_ids? } makes a ONE-TIME
 * meeting instead: no series, its own scope (default: no apps) and its own people. */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
  const b = await readJsonObject(req);
  let heldAt: Date;
  if (b.held_at) {
    const t = Date.parse(String(b.held_at));
    if (Number.isNaN(t)) return fail("Meeting time must be a valid date");
    heldAt = new Date(t);
  } else heldAt = new Date();
  const sb = getSupabase();
  if (b.one_time === true) return createOneTime(u.uid, b, heldAt);
  let series;
  if (b.series_id !== undefined) {
    if (!isUuid(b.series_id)) return fail("Pick a series");
    const { data } = await sb.from("meeting_series").select(SERIES_SELECT).eq("id", b.series_id).maybeSingle();
    if (!data) return fail("Series not found", 404);
    series = shapeSeries(data as Record<string, unknown>);
  } else series = await ensureDefaultSeries(u.uid);
  const app_ids = series.app_ids;
  const title = cleanLine(b.title, LIMITS.meetingTitle) || defaultTitle(heldAt, series.name);

  // One open meeting per series keeps "since the last meeting" unambiguous.
  const { data: open } = await sb.from("meetings").select("id, title").eq("status", "open").eq("series_id", series.id).limit(1).maybeSingle();
  if (open && b.force !== true) {
    return NextResponse.json({ error: `“${open.title}” is still open in this series — close it first, or confirm to create another.`, open_id: open.id }, { status: 409 });
  }
  const { data, error } = await sb
    .from("meetings")
    .insert({ title, held_at: heldAt.toISOString(), created_by: u.uid, series_id: series.id, app_ids })
    .select(MEETING_SELECT)
    .single();
  if (error) return serverError(error);
  const m = shapeMeeting(data as unknown as Record<string, unknown>);
  after(() => logActivity({ action: "meeting.create", entityType: "meeting", entityId: m.id, summary: `Created meeting “${m.title}”` }));
  return NextResponse.json({ meeting: m });
}

/** (038) A one-time meeting: outside every series (no carry-forward, no repeats), its own people. */
async function createOneTime(uid: string, b: Record<string, unknown>, heldAt: Date) {
  const sb = getSupabase();
  const apps = b.app_ids === undefined ? [NO_APPS_ID] : parseUuidList(b.app_ids, 50);
  if (apps === null) return fail("Invalid app list");
  const wanted = b.member_ids === undefined ? [] : parseUuidList(b.member_ids, 100);
  if (wanted === null) return fail("Invalid people list");
  const title = cleanLine(b.title, LIMITS.meetingTitle) || defaultTitle(heldAt, "Meeting");
  // Only active teammates take part; admins see every meeting already.
  const { data: people } = wanted.length ? await sb.from("users").select("id").in("id", wanted).eq("role", "member").eq("is_active", true) : { data: [] as { id: string }[] };
  const member_ids = (people ?? []).map((x) => x.id as string);
  const { data, error } = await sb
    .from("meetings")
    .insert({ title, held_at: heldAt.toISOString(), created_by: uid, series_id: null, app_ids: normalizeScope(apps), notes: cleanText(b.notes, LIMITS.meetingNotes) || null })
    .select(MEETING_SELECT)
    .single();
  if (error) return serverError(error);
  const m = shapeMeeting(data as unknown as Record<string, unknown>);
  if (member_ids.length) {
    const { error: mErr } = await sb.from("meeting_members").insert(member_ids.map((user_id) => ({ meeting_id: m.id, user_id, added_by: uid })));
    if (mErr) {
      // A meeting nobody can open is worse than none: undo and report.
      await sb.from("meetings").delete().eq("id", m.id);
      return serverError(mErr);
    }
  }
  after(() => logActivity({ action: "meeting.create", entityType: "meeting", entityId: m.id, summary: `Created one-time meeting “${m.title}”` }));
  return NextResponse.json({ meeting: { ...m, member_ids } });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
