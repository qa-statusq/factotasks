import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { cleanText, isUuid, oneOf } from "@/lib/validate";
import { LIMITS, NOTE_KINDS } from "@/lib/domain";
import { parseLink } from "@/app/api/meetings/[id]/notes/route";
import { canAccessMeeting } from "@/lib/series-access";
import type { SessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

async function load(id: string) {
  const { data } = await getSupabase().from("meeting_notes").select("id, meeting_id, body, link_url, created_by, meeting:meetings(series_id, status)").eq("id", id).maybeSingle();
  if (!data) return null;
  const mt = (Array.isArray(data.meeting) ? data.meeting[0] : data.meeting) as { series_id?: string | null; status?: string } | null;
  return { id: data.id as string, body: (data.body as string) ?? "", link_url: (data.link_url as string | null) ?? null, meeting_id: data.meeting_id as string, created_by: (data.created_by as string | null) ?? null, series_id: mt?.series_id ?? null, open: mt?.status !== "finalized" };
}

/** Admins change any minute line; a member of the meeting's series changes the ones they wrote, while it is open. */
async function mayChange(u: SessionUser, n: { meeting_id: string; created_by: string | null; series_id: string | null; open: boolean }): Promise<boolean> {
  if (u.role === "admin") return true;
  return n.open && n.created_by === u.uid && (await canAccessMeeting(u, { id: n.meeting_id, series_id: n.series_id }));
}

/** Edit a minute line (admins: any, open or closed; members of the series: their own). */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Note not found", 404);
  const n = await load(id);
  if (!n) return fail("Note not found", 404);
  if (!(await mayChange(u, n))) return NextResponse.json({ error: "Only its author or an admin can change this note" }, { status: 403 });
  const b = await readJsonObject(req);
  const patch: Record<string, unknown> = {};
  if ("body" in b) patch.body = cleanText(b.body, LIMITS.note);
  if ("kind" in b) {
    const kind = oneOf(b.kind, NOTE_KINDS);
    if (!kind) return fail("Invalid kind");
    patch.kind = kind;
  }
  if ("link_url" in b || "link_label" in b) {
    const link = parseLink(b);
    if ("error" in link) return fail(link.error);
    patch.link_url = link.url;
    patch.link_label = link.label;
  }
  // A note is its words or its link — never neither.
  const linkAfter = "link_url" in patch ? (patch.link_url as string | null) : n.link_url;
  const bodyAfter = "body" in patch ? (patch.body as string) : n.body;
  if (!bodyAfter && !linkAfter) return fail("Write the note or add a link");
  if (!Object.keys(patch).length) return fail("Nothing to update");
  const { error } = await getSupabase().from("meeting_notes").update(patch).eq("id", id);
  if (error) return serverError(error);
  return ok();
}

async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Note not found", 404);
  if (u.role !== "admin") {
    const n = await load(id);
    if (!n) return fail("Note not found", 404);
    if (!(await mayChange(u, n))) return NextResponse.json({ error: "Only its author or an admin can delete this note" }, { status: 403 });
  }
  const { error, data } = await getSupabase().from("meeting_notes").delete().eq("id", id).select("id");
  if (error) return serverError(error);
  if (!data?.length) return fail("Note not found", 404);
  return ok();
}

export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
