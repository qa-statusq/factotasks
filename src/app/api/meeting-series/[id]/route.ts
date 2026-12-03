import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { cleanLine, isUniqueViolation, isUuid, parseUuidList } from "@/lib/validate";
import { SERIES_NAME_MAX, parseRecur, normalizeScope } from "@/lib/meetings";

export const dynamic = "force-dynamic";

/** Rename / change the scope (admin). Colours are automatic. */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
  const { id } = await params;
  if (!isUuid(id)) return fail("Series not found", 404);
  const b = await readJsonObject(req);
  const patch: Record<string, unknown> = {};
  if ("name" in b) {
    const name = cleanLine(b.name, SERIES_NAME_MAX);
    if (!name) return fail("Name can't be empty");
    patch.name = name;
  }
  if ("app_ids" in b) {
    const ids = parseUuidList(b.app_ids, 50);
    if (ids === null) return fail("Invalid app list");
    patch.app_ids = normalizeScope(ids);
  }
  if ("app_order" in b) {
    const ids = parseUuidList(b.app_order, 60);
    if (ids === null) return fail("Invalid app order");
    patch.app_order = ids;
  }
  if ("auto_close" in b) patch.auto_close = b.auto_close === true;
  // (048) The MOM format.
  if ("mom_template" in b) {
    if (b.mom_template !== "timeline" && b.mom_template !== "points") return fail("Invalid MOM format");
    patch.mom_template = b.mom_template;
  }
  const recur = parseRecur(b);
  if (recur && "error" in recur) return fail(recur.error);
  if (recur) Object.assign(patch, recur);
  let memberIds: string[] | null = null;
  if ("member_ids" in b) {
    memberIds = parseUuidList(b.member_ids, 100);
    if (memberIds === null) return fail("Invalid people list");
  }
  // (041) Who may edit and finalize the MOM draft: people of this series only (checked below).
  let editorIds: string[] | null = null;
  if ("mom_editor_ids" in b) {
    editorIds = parseUuidList(b.mom_editor_ids, 100);
    if (editorIds === null) return fail("Invalid MOM editor list");
  }
  if (!Object.keys(patch).length && memberIds === null && editorIds === null) return fail("Nothing to update");
  if (memberIds !== null) {
    // Only real teammates can take part; admins run every series already.
    const sb = getSupabase();
    const { data: users } = memberIds.length ? await sb.from("users").select("id").in("id", memberIds).eq("role", "member") : { data: [] as { id: string }[] };
    const valid = new Set((users ?? []).map((x) => x.id as string));
    const keep = memberIds.filter((x) => valid.has(x));
    const { data: cur } = await sb.from("meeting_series_members").select("user_id").eq("series_id", id);
    const have = new Set((cur ?? []).map((x) => x.user_id as string));
    const add = keep.filter((x) => !have.has(x));
    const drop = [...have].filter((x) => !keep.includes(x));
    // A failed write must not read as saved: a removed person would keep every meeting and recording.
    if (add.length) {
      const { error: e } = await sb.from("meeting_series_members").upsert(add.map((user_id) => ({ series_id: id, user_id, added_by: u.uid })), { onConflict: "series_id,user_id", ignoreDuplicates: true });
      if (e) return serverError(e);
    }
    if (drop.length) {
      const { error: e } = await sb.from("meeting_series_members").delete().eq("series_id", id).in("user_id", drop);
      if (e) return serverError(e);
    }
    if (!Object.keys(patch).length && editorIds === null) {
      after(() => logActivity({ action: "meeting.series.update", entityType: "meeting_series", entityId: id, summary: `Updated the people of a meeting series` }));
      return ok();
    }
  }
  if (editorIds !== null) {
    const { data: people } = await getSupabase().from("meeting_series_members").select("user_id").eq("series_id", id);
    const inSeries = new Set((people ?? []).map((x) => x.user_id as string));
    patch.mom_editor_ids = editorIds.filter((x) => inSeries.has(x));
  }
  const { data, error } = await getSupabase().from("meeting_series").update(patch).eq("id", id).select("id, name").maybeSingle();
  if (error) return isUniqueViolation(error) ? fail("A series with that name already exists", 409) : serverError(error);
  if (!data) return fail("Series not found", 404);
  // Open meetings of the series follow its scope (closed ones keep theirs).
  if ("app_ids" in patch) {
    const { error: mErr } = await getSupabase().from("meetings").update({ app_ids: patch.app_ids }).eq("series_id", id).eq("status", "open");
    if (mErr) console.error("[series] open meetings not synced:", mErr);
  }
  after(() => logActivity({ action: "meeting.series.update", entityType: "meeting_series", entityId: id, summary: `Updated meeting series “${data.name}”` }));
  return ok();
}

/** Delete a series (admin). Its meetings are kept and become one-time meetings (038): the
 * series' people are copied onto each of them first, so nobody loses a meeting they took part in. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 });
  const { id } = await params;
  if (!isUuid(id)) return fail("Series not found", 404);
  const sb = getSupabase();
  const { count } = await sb.from("meeting_series").select("id", { count: "exact", head: true });
  if ((count ?? 0) <= 1) return fail("Keep at least one series");
  const [{ data: ms, error: mErr }, { data: people, error: pErr }] = await Promise.all([
    sb.from("meetings").select("id").eq("series_id", id),
    sb.from("meeting_series_members").select("user_id").eq("series_id", id),
  ]);
  if (mErr || pErr) return serverError((mErr ?? pErr)!);
  const rows = (ms ?? []).flatMap((m) => (people ?? []).map((p) => ({ meeting_id: m.id as string, user_id: p.user_id as string, added_by: u.uid })));
  for (let i = 0; i < rows.length; i += 500) {
    const { error: e } = await sb.from("meeting_members").upsert(rows.slice(i, i + 500), { onConflict: "meeting_id,user_id", ignoreDuplicates: true });
    if (e) return serverError(e);
  }
  const { data, error } = await sb.from("meeting_series").delete().eq("id", id).select("id, name").maybeSingle();
  if (error) return serverError(error);
  if (!data) return fail("Series not found", 404);
  after(() => logActivity({ action: "meeting.series.delete", entityType: "meeting_series", entityId: id, summary: `Deleted meeting series “${data.name}”` }));
  return ok();
}

export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
