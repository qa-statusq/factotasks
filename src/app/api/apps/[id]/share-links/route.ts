import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, readJsonObject, serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { logActivity } from "@/lib/activity";
import { hashToken, MAX_LINKS_PER_APP, newToken } from "@/lib/share-links";

export const dynamic = "force-dynamic";

export type ShareLinkRow = { id: string; label: string | null; created_at: string; revoked_at: string | null; last_viewed_at: string | null; views: number };

const missing = (e: { message?: string } | null) => !!e && /share_links/i.test(e.message ?? "");

async function admin(params: Promise<{ id: string }>) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Only admins manage client links", 403);
  const { id } = await params;
  if (!isUuid(id)) return fail("App not found", 404);
  return { u, id };
}

/** The app's client links (admins). The token itself is never stored, so it is not listed. */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const { data, error } = await getSupabase().from("share_links").select("id, label, created_at, revoked_at, last_viewed_at, views").eq("app_id", a.id).order("created_at", { ascending: false }).limit(50);
  if (error) return missing(error) ? fail("Client links need the database update (069)", 503) : serverError(error);
  return NextResponse.json({ links: (data ?? []) as ShareLinkRow[] });
}

/** Make a link: { label } -> { link, url } (the only time the full link is seen). */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const b = await readJsonObject(req);
  const label = typeof b.label === "string" ? b.label.replace(/\s+/g, " ").trim().slice(0, 80) || null : null;
  const sb = getSupabase();
  const { data: app } = await sb.from("apps").select("name").eq("id", a.id).maybeSingle();
  if (!app) return fail("App not found", 404);
  const { count } = await sb.from("share_links").select("id", { count: "exact", head: true }).eq("app_id", a.id).is("revoked_at", null);
  if ((count ?? 0) >= MAX_LINKS_PER_APP) return fail(`Up to ${MAX_LINKS_PER_APP} live links per app — revoke an old one first`);
  const token = newToken();
  const { data, error } = await sb.from("share_links").insert({ app_id: a.id, token_hash: hashToken(token), label, created_by: a.u.uid }).select("id, label, created_at, revoked_at, last_viewed_at, views").single();
  if (error) return missing(error) ? fail("Client links need the database update (069)", 503) : serverError(error);
  await logActivity({ action: "app.share_link", entityType: "app", entityId: a.id, summary: `Made a client link for “${app.name}”${label ? ` (${label})` : ""}` });
  return NextResponse.json({ link: data as ShareLinkRow, path: `/share/${token}` });
}

/** Revoke: ?link=<id>. */
async function handleDELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const a = await admin(params);
  if (a instanceof NextResponse) return a;
  const link = req.nextUrl.searchParams.get("link");
  if (!link || !isUuid(link)) return fail("Link not found", 404);
  const { data, error } = await getSupabase().from("share_links").update({ revoked_at: new Date().toISOString() }).eq("id", link).eq("app_id", a.id).is("revoked_at", null).select("id");
  if (error) return serverError(error);
  if (!data?.length) return fail("Link not found or already revoked", 404);
  await logActivity({ action: "app.share_link_revoked", entityType: "app", entityId: a.id, summary: "Revoked a client link" });
  return NextResponse.json({ ok: true });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
export const DELETE = withErrors(handleDELETE);
