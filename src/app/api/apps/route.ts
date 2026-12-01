import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { visibleAppIds } from "@/lib/visibility";
import { getSupabase } from "@/lib/supabase";
import { serverError, readJsonObject, fail, memberJson, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { isUniqueViolation, oneOf, parseUuidList } from "@/lib/validate";
import { APP_COLORS, APP_ROLES } from "@/lib/domain";
import { pickDistinctColor } from "@/lib/colors";
import { appPatch } from "@/lib/apps";
import { resolveAppIcons, iconPatch, backfillAppIcons } from "@/lib/app-icon";

export const dynamic = "force-dynamic";

/** Every app with live counts, members and latest/next release — one RPC. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const sb = getSupabase();
  const [{ data, error }, allowed] = await Promise.all([sb.rpc("apps_overview"), visibleAppIds(u)]);
  if (error) return serverError(error);
  // Members see only the apps they belong to.
  const apps = ((data ?? []) as { id: string; icon_url?: string | null; icon_android_url?: string | null; icon_ios_url?: string | null; android_package?: string | null; ios_bundle_id?: string | null }[]).filter((a) => allowed === null || allowed.includes(a.id));
  // Fill in store icons (per platform) for apps that still miss one — after the reply, never on its path.
  after(() =>
    backfillAppIcons(apps, async (id, patch) => {
      const { error } = await sb.from("apps").update(patch).eq("id", id);
      if (error) throw error;
    })
  );
  return memberJson(u, { apps });
}

/** Add an app (admin only). Optional initial members. */
async function handlePOST(req: NextRequest) {
  // The caller once (not a guard and then a second session read).
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  if (me.role !== "admin") return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  const b = await readJsonObject(req);
  const v = appPatch(b, false);
  if ("error" in v) return fail(v.error);
  const patch = v.patch;
  if (patch.has_android === false && patch.has_ios === false) return fail("An app needs at least one platform");
  if (patch.has_android === undefined) patch.has_android = true;
  if (patch.has_ios === undefined) patch.has_ios = false;

  const sb = getSupabase();
  // Colours are never chosen by hand: take the palette entry its siblings use least.
  const { data: existing } = await sb.from("apps").select("color");
  patch.color = pickDistinctColor((existing || []).map((r) => r.color as string), APP_COLORS);
  const { data: app, error } = await sb
    .from("apps")
    .insert({ ...patch, created_by: me.uid })
    .select("id, name")
    .single();
  if (error) {
    if (isUniqueViolation(error)) return NextResponse.json({ error: "An app with that name already exists" }, { status: 409 });
    return serverError(error);
  }

  // Initial members: [{ user_id, app_role }]
  const members = Array.isArray(b.members) ? (b.members as Record<string, unknown>[]) : [];
  const ids = parseUuidList(members.map((m) => m.user_id), 50);
  const addMembers = async () => {
    if (!members.length || !ids) return;
    const rows = members
      .map((m) => ({ app_id: app.id, user_id: String(m.user_id).toLowerCase(), app_role: oneOf(m.app_role, APP_ROLES) ?? "developer" }))
      .filter((r, i, arr) => arr.findIndex((x) => x.user_id === r.user_id) === i);
    const { error: mErr } = await sb.from("app_members").insert(rows);
    if (mErr) console.error("[apps] initial members failed:", mErr);
  };
  // Store icons, best effort — the listings are public, so no key is needed.
  const addIcons = async () => {
    const icons = iconPatch(await resolveAppIcons(patch.android_package as string | null, patch.ios_bundle_id as string | null));
    if (Object.keys(icons).length) await sb.from("apps").update(icons).eq("id", app.id);
  };
  // Independent: the members are written while the store listings are read.
  await Promise.all([addMembers(), addIcons()]);

  after(() => logActivity({ action: "app.create", entityType: "app", entityId: app.id, summary: `Added app “${app.name}”` }));
  return NextResponse.json({ app: { id: app.id, name: app.name } });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
