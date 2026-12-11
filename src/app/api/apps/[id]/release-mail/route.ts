import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { logActivity } from "@/lib/activity";
import { mailFrom, mailReady } from "@/lib/mail";
import { isEmail, sendTestMail } from "@/lib/release-mail";
import { rateLimitedLocal } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_RECIPIENTS = 100;
const missing = (m: string) => /release_mail_(to|on)|column/.test(m);

async function admin(): Promise<NextResponse | { uid: string; email: string }> {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Admin access required", 403);
  return { uid: u.uid, email: u.email };
}

/** The app's release list, its switch, and whether sending is set up (admins). */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await admin();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  const { data, error } = await getSupabase().from("apps").select("release_mail_to, release_mail_on").eq("id", id).maybeSingle();
  if (error) return missing(error.message) ? ok({ to: [], on: true, ready: false, from: null, schema: false }) : serverError(error);
  if (!data) return fail("App not found", 404);
  return ok({ to: data.release_mail_to ?? [], on: data.release_mail_on !== false, ready: mailReady(), from: mailFrom(), schema: true });
}

/**
 * Save the list and/or the switch. { add: [...] } / { remove: "a@b.c" } change the list AS SAVED (a tab
 * showing an older copy can't wipe addresses added meanwhile); { to: [...] } replaces it whole.
 */
async function handlePUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await admin();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  const b = await readJsonObject(req);
  const patch: Record<string, unknown> = {};
  const norm = (x: unknown) => (typeof x === "string" ? x.trim().toLowerCase() : "");
  if (b.add !== undefined || b.remove !== undefined) {
    const add = (Array.isArray(b.add) ? b.add : b.add === undefined ? [] : [b.add]).map(norm).filter(Boolean);
    const bad = add.find((x) => !isEmail(x) || x.length > 254);
    if (bad) return fail(`“${bad}” isn't a valid email address`);
    const remove = norm(b.remove);
    const cur = await getSupabase().from("apps").select("release_mail_to").eq("id", id).maybeSingle();
    if (cur.error) return missing(cur.error.message) ? fail("Run migration 062 first", 409) : serverError(cur.error);
    if (!cur.data) return fail("App not found", 404);
    const list = [...new Set([...((cur.data.release_mail_to as string[] | null) ?? []), ...add])].filter((x) => x !== remove);
    if (list.length > MAX_RECIPIENTS) return fail(`At most ${MAX_RECIPIENTS} people per app`);
    patch.release_mail_to = list;
  } else if (b.to !== undefined) {
    if (!Array.isArray(b.to)) return fail("Send the list of email addresses");
    const list = [...new Set((b.to as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const bad = list.find((x) => !isEmail(x) || x.length > 254);
    if (bad) return fail(`“${bad}” isn't a valid email address`);
    if (list.length > MAX_RECIPIENTS) return fail(`At most ${MAX_RECIPIENTS} people per app`);
    patch.release_mail_to = list;
  }
  if (b.on !== undefined) {
    if (typeof b.on !== "boolean") return fail("on must be true or false");
    patch.release_mail_on = b.on;
  }
  if (!Object.keys(patch).length) return fail("Nothing to update");
  const { data, error } = await getSupabase().from("apps").update(patch).eq("id", id).select("name, release_mail_to, release_mail_on").maybeSingle();
  if (error) return missing(error.message) ? fail("Run migration 062 first", 409) : serverError(error);
  if (!data) return fail("App not found", 404);
  const what = [patch.release_mail_to ? `list: ${(patch.release_mail_to as string[]).length} people` : "", patch.release_mail_on !== undefined ? (patch.release_mail_on ? "switched on" : "switched off") : ""].filter(Boolean).join(", ");
  after(() => logActivity({ action: "app.update", entityType: "app", entityId: id, summary: `Release emails for “${data.name}” (${what})` }));
  return ok({ to: data.release_mail_to ?? [], on: data.release_mail_on !== false });
}

/** A test email to one address the admin types (default: their own), never to the list. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await admin();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  const limited = rateLimitedLocal(u.uid, "release-mail-test", 5, 600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const to = typeof b.to === "string" && b.to.trim() ? b.to.trim().toLowerCase() : u.email;
  if (!isEmail(to) || to.length > 254) return fail(`“${to}” isn't a valid email address`);
  const out = await sendTestMail(id, to);
  if ("error" in out) return fail(out.error, 502);
  return ok({ to });
}

export const GET = withErrors(handleGET);
export const PUT = withErrors(handlePUT);
export const POST = withErrors(handlePOST);
