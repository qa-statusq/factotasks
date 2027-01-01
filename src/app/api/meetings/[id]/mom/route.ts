import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { isUuid, parseDate } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { displayName } from "@/lib/name";
import { loadMeeting } from "@/lib/meetings";
import { canAccessMeeting } from "@/lib/series-access";
import { logActivity } from "@/lib/activity";
import { buildMom, readMom, saveDraft, setFinal, discardDraft, momEditorIds, type MomView } from "@/lib/mom";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function guard(params: Promise<{ id: string }>) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return { res: u };
  const { id } = await params;
  if (!isUuid(id)) return { res: fail("Meeting not found", 404) };
  const m = await loadMeeting(id);
  if (!m) return { res: fail("Meeting not found", 404) };
  if (!(await canAccessMeeting(u, m))) return { res: NextResponse.json({ error: "Meetings are managed by admins" }, { status: 403 }) };
  // Admins, and the members picked to edit the MOM (on the series, or on a one-time meeting).
  const canEdit = u.role === "admin" || (await momEditorIds(m as { id: string; series_id: string | null })).includes(u.uid);
  return { u, m, canEdit };
}

/** How many times one MOM editor (not an admin) may make a meeting's MOM. */
const EDITOR_MAKES = 2;
const makesLeft = (u: { uid: string; role: string }, v: MomView) => (u.role === "admin" ? null : Math.max(0, EDITOR_MAKES - (v.makes?.[u.uid] ?? 0)));
const send = (u: { uid: string; role: string }, v: MomView, canEdit: boolean) => {
  const rest: MomView = { ...v };
  delete rest.makes;
  return memberJson(u, { mom: { ...rest, can_edit: canEdit, makes_left: canEdit ? makesLeft(u, v) : 0 } });
};

/**
 * (041) The meeting's MOM. Admins and MOM editors get the draft; everyone else on the meeting
 * gets it once it is FINALIZED (never a draft). Members never get the recipients' addresses.
 */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("res" in g) return g.res;
  const v = await readMom(g.m.id);
  if (!v) return fail("Meeting not found", 404);
  if (g.u.role !== "admin") {
    const visible = v.draft && (v.status === "final" || g.canEdit);
    const shown = visible && v.draft ? { ...v, draft: { ...v.draft, recipients: [], warning: null } } : { ...v, draft: null, status: null };
    return send(g.u, shown, g.canEdit);
  }
  return send(g.u, v, true);
}

/**
 * Body:
 *   { action: "make", deadline?, include_open?, include_others?, include_done?, actions?: "none" | "extra" | "only", decisions?: boolean, template?: "timeline" | "points" (one-time meetings) }   admins; MOM editors twice per meeting each
 *   { action: "save", draft }                                     admins and MOM editors
 *   { action: "finalize" }                                        admins and MOM editors
 *   { action: "unfinalize" }                                      admins and MOM editors
 *   { action: "discard" }                                         admins (drops a draft)
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(params);
  if ("res" in g) return g.res;
  const { u, m, canEdit } = g;
  const b0 = await readJsonObject(req);
  const adminOnly = b0.action === "discard";
  if (adminOnly ? u.role !== "admin" : !canEdit) return NextResponse.json({ error: adminOnly ? "Only an admin can do that" : "You can't edit this MOM" }, { status: 403 });
  const b = b0;
  const me = displayName(u.firstName, u.lastName) || u.email.split("@")[0];
  // The copy the person was looking at (its saved stamp): a change made by someone else since is never overwritten.
  const base = typeof b.base === "string" || b.base === null ? (b.base as string | null) : undefined;
  let r;
  if (b.action === "make") {
    const limited = await rateLimited(u.uid, "mom", 15, 600);
    if (limited) return limited;
    const deadline = b.deadline == null || b.deadline === "" ? null : parseDate(b.deadline);
    if (b.deadline && !deadline) return fail("Pick a valid date");
    // keep_settings: options left out keep the MOM's saved ones; if_no_draft: refuse (409 draft_exists) when a draft exists.
    const keep = b.keep_settings === true;
    if (b.template !== undefined && b.template !== "timeline" && b.template !== "points") return fail("Invalid MOM format");
    r = await buildMom(m.id, {
      template: b.template as "timeline" | "points" | undefined,
      deadline,
      includeOpen: keep && typeof b.include_open !== "boolean" ? undefined : b.include_open === true,
      includeOthers: keep && typeof b.include_others !== "boolean" ? undefined : b.include_others === true,
      includeDone: keep && typeof b.include_done !== "boolean" ? undefined : b.include_done === true,
      actions: b.actions === "extra" || b.actions === "only" ? b.actions : "none",
      decisions: keep && typeof b.decisions !== "boolean" ? undefined : b.decisions === true,
      signer: me,
      countFor: u.role === "admin" ? undefined : u.uid,
      makeLimit: EDITOR_MAKES,
      keepSettings: keep,
      onlyIfNoDraft: b.if_no_draft === true,
    });
  } else if (b.action === "save") r = await saveDraft(m.id, b.draft, base);
  else if (b.action === "finalize" || b.action === "unfinalize") {
    r = await setFinal(m.id, b.action === "finalize", me, base);
    if (!("error" in r)) after(() => logActivity({ action: `meeting.mom.${b.action}`, entityType: "meeting", entityId: m.id, summary: `${b.action === "finalize" ? "Finalized" : "Unfinalized"} the MOM of “${m.title}”` }));
  } else if (b.action === "discard") {
    r = await discardDraft(m.id, base);
    if (!("error" in r)) after(() => logActivity({ action: "meeting.mom.discard", entityType: "meeting", entityId: m.id, summary: `Discarded the MOM draft of “${m.title}”` }));
  } else return fail("Unknown action");
  if ("error" in r) return "code" in r && r.code ? NextResponse.json({ error: r.error, code: r.code }, { status: r.status }) : fail(r.error, r.status);
  if (u.role !== "admin" && r.draft) r = { ...r, draft: { ...r.draft, recipients: [], warning: null } };
  return send(u, r, canEdit);
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
