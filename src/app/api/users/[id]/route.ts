import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { invalidateAuthCache } from "@/lib/auth";
import { getSupabase } from "@/lib/supabase";
import { hashPassword } from "@/lib/password";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { passwordProblem } from "@/lib/password-rules";
import { confirmSelf } from "@/lib/reauth";
import { adminIds, notifyUsers } from "@/lib/notify";
import { cleanName, displayName } from "@/lib/name";
import { cleanLine, isHexColor, isUuid, oneOf } from "@/lib/validate";
import { DEPARTMENTS, LIMITS } from "@/lib/domain";

export const dynamic = "force-dynamic";

async function adminCount(sb: ReturnType<typeof getSupabase>): Promise<number> {
  const { count } = await sb.from("users").select("id", { count: "exact", head: true }).eq("role", "admin").eq("is_active", true);
  return count ?? 0;
}

/** Admin edits a teammate: role, department, title, name, colour, active flag, meetings-only access,
 * or a password reset (which revokes their sessions and forces a new password). */
async function handlePATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // The verified caller itself (never a second, unguarded lookup that could come back null and
  // quietly skip the "not yourself" checks below).
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  if (me.role !== "admin") return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  const { id } = await params;
  if (!isUuid(id)) return fail("User not found", 404);
  const b = await readJsonObject(req);
  const sb = getSupabase();

  const { data: target } = await sb.from("users").select("role, token_version, is_active, first_name, last_name, email, department, title, meetings_only").eq("id", id).maybeSingle();
  if (!target) return fail("User not found", 404);

  // Your own password is changed in Profile, with the current one: never through this route.
  const resets = typeof b.password === "string" && b.password.length > 0;
  if (resets && id === me.uid) return fail("Change your own password in Profile");
  const promotes = b.role === "admin" && target.role !== "admin";
  if (resets) {
    const weak = passwordProblem(b.password, [target.email as string, target.first_name as string | null, target.last_name as string | null]);
    if (weak) return fail(weak);
  }
  // Taking over an account or making an admin: the acting admin proves it is them.
  if (resets || promotes) {
    const no = await confirmSelf(me, b.confirm_password);
    if (no) return no;
  }

  const update: Record<string, unknown> = {};
  const changes: string[] = [];

  if (b.role === "admin" || b.role === "member") {
    if (b.role !== target.role && id === me.uid) return fail("You can't change your own role");
    if (b.role !== target.role) {
      // Never let the last active admin demote themselves/anyone out of admin.
      if (target.role === "admin" && b.role === "member" && target.is_active && (await adminCount(sb)) <= 1) {
        return fail("At least one active admin is required");
      }
      update.role = b.role;
      changes.push(`role → ${b.role}`);
    }
  }
  if (typeof b.is_active === "boolean" && b.is_active !== target.is_active) {
    if (id === me.uid) return fail("You can't deactivate your own account");
    if (!b.is_active && target.role === "admin" && (await adminCount(sb)) <= 1) return fail("At least one active admin is required");
    update.is_active = b.is_active;
    // Deactivation kills every session immediately (token_version bump below)
    // and every push device: a lost phone must not keep receiving task titles.
    if (!b.is_active) await sb.from("push_subscriptions").delete().eq("user_id", id);
    changes.push(b.is_active ? "re-activated" : "deactivated");
  }
  if (resets) {
    update.password_hash = await hashPassword(b.password);
    update.must_change_password = true;
    // A reset unlocks the account: its account-wide key and every per-address key (LIKE wildcards escaped).
    const mailKey = `email:${String(target.email).toLowerCase()}`;
    const likeSafe = mailKey.replace(/[\\%_]/g, (c) => "\\" + c);
    await Promise.all([
      sb.from("push_subscriptions").delete().eq("user_id", id),
      sb.from("auth_throttle").delete().eq("key", mailKey),
      sb.from("auth_throttle").delete().like("key", `${likeSafe}|ip:%`),
    ]);
    changes.push("password reset");
  }
  if ("first_name" in b || "last_name" in b) {
    const first = cleanName(b.first_name ?? target.first_name);
    const last = cleanName(b.last_name ?? target.last_name);
    if (!first) return fail("First name can't be empty");
    update.first_name = first;
    update.last_name = last || null;
    if (first !== target.first_name || (last || null) !== (target.last_name ?? null)) changes.push(`name → ${displayName(first, last)}`);
  }
  if ("department" in b) {
    const d = oneOf(b.department, DEPARTMENTS);
    if (!d) return fail("Pick a valid department");
    update.department = d;
    if (d !== (target as { department?: string }).department) changes.push(`department → ${d}`);
  }
  if ("title" in b) {
    update.title = cleanLine(b.title, LIMITS.userTitle) || null;
    if (update.title !== ((target as { title?: string | null }).title ?? null)) changes.push("title");
  }
  if ("color" in b) {
    if (!isHexColor(b.color)) return fail("Pick a valid colour");
    update.color = String(b.color).toLowerCase();
    changes.push("colour");
  }
  // (037) Meetings-only access: a member who joins meetings but works on no app.
  if (typeof b.meetings_only === "boolean" && b.meetings_only !== !!(target as { meetings_only?: boolean }).meetings_only) {
    update.meetings_only = b.meetings_only;
    changes.push(b.meetings_only ? "access → meetings only" : "access → full panel");
  }
  if (Object.keys(update).length === 0) {
    // The state asked for already holds (a retried request, two admins): not an error.
    const asked = (b.role === "admin" || b.role === "member") && b.role === target.role ? true : (typeof b.is_active === "boolean" && b.is_active === target.is_active) || typeof b.meetings_only === "boolean";
    return asked ? ok({ unchanged: true }) : fail("Nothing to update");
  }

  // Anything that must end existing sessions bumps token_version.
  if (update.password_hash || update.is_active === false || update.role) {
    update.token_version = Number(target.token_version ?? 0) + 1;
  }

  const { error } = await sb.from("users").update(update).eq("id", id);
  if (error) return serverError(error);
  // Check-then-act closed: re-verify the admin floor after the write.
  if ((update.role === "member" || update.is_active === false) && target.role === "admin" && (await adminCount(sb)) === 0) {
    await sb.from("users").update({ role: "admin", is_active: true }).eq("id", id);
    invalidateAuthCache(id);
    return fail("At least one active admin is required");
  }
  invalidateAuthCache(id);
  if (promotes || (resets && target.role === "admin")) {
    const by = displayName(me.firstName, me.lastName) || me.email;
    const whom = displayName(target.first_name, target.last_name) || (target.email as string);
    after(async () => notifyUsers({ userIds: await adminIds(), kind: "security.admin", url: "/team", message: promotes ? `${by} made ${whom} an admin` : `${by} reset the password of ${whom}, an admin` }));
  }
  after(() => logActivity({ action: "user.update", entityType: "user", entityId: id, summary: `Updated ${displayName(target.first_name, target.last_name) || target.email} (${changes.join(", ")})` }));
  return ok();
}

/** Remove a teammate entirely (admin only). History keeps their name via the
 * denormalised activity email; task rows keep working (FKs set null). Prefer
 * deactivation — it keeps the person visible on old tasks. */
async function handleDELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // The verified caller itself (never a second, unguarded lookup that could come back null and
  // quietly skip the "not yourself" checks below).
  const me = await requireAccessUser();
  if (me instanceof NextResponse) return me;
  if (me.role !== "admin") return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  const { id } = await params;
  if (!isUuid(id)) return fail("User not found", 404);
  if (me.uid === id) return fail("You can't remove your own account");

  const sb = getSupabase();
  const { data: target } = await sb.from("users").select("role, is_active, first_name, last_name, email").eq("id", id).maybeSingle();
  if (!target) return fail("User not found", 404);
  if (target.role === "admin" && target.is_active && (await adminCount(sb)) <= 1) return fail("At least one active admin is required");

  // The floor is checked and the row removed under one lock, so two admins removing each other
  // at the same moment leave one of them — never a restored row stripped of its memberships.
  const { data: removed, error } = await sb.rpc("user_delete_guarded", { p_id: id });
  if (error) return serverError(error);
  if (removed === false) return fail("At least one active admin is required", 409);
  invalidateAuthCache(id);
  after(() => logActivity({ action: "user.remove", entityType: "user", entityId: id, summary: `Removed ${displayName(target.first_name, target.last_name) || target.email}` }));
  return ok();
}

export const PATCH = withErrors(handlePATCH);
export const DELETE = withErrors(handleDELETE);
