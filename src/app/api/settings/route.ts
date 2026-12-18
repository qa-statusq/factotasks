import { NextRequest, NextResponse, after } from "next/server";
import { requireAdmin, requireAuth } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { logActivity } from "@/lib/activity";
import { getSettings, invalidateSettingsCache } from "@/lib/settings";
import { cleanLine } from "@/lib/validate";

export const dynamic = "force-dynamic";

/** Workspace settings. Readable by everyone (the UI explains the approval
 * policy to members); writable by admins only. */
async function handleGET() {
  const denied = await requireAuth();
  if (denied) return denied;
  return NextResponse.json({ settings: await getSettings() });
}

async function handlePATCH(req: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const b = await readJsonObject(req);
  const rows: { key: string; value: unknown }[] = [];
  const changes: string[] = [];

  if (b.approval_policy && typeof b.approval_policy === "object") {
    const mode = (b.approval_policy as { mode?: unknown }).mode;
    if (mode !== "done_only" && mode !== "all" && mode !== "none") return fail("Invalid approval policy");
    rows.push({ key: "approval_policy", value: { mode } });
    changes.push(`approval policy → ${mode}`);
  }
  if ("workspace_name" in b) {
    const name = cleanLine(b.workspace_name, 60);
    if (!name) return fail("Workspace name can't be empty");
    rows.push({ key: "workspace_name", value: name });
    changes.push(`workspace name → ${name}`);
  }
  if ("chat_access" in b) {
    if (b.chat_access !== "all" && b.chat_access !== "admins" && b.chat_access !== "off") return fail("Invalid chat setting");
    rows.push({ key: "chat_access", value: b.chat_access });
    changes.push(`chat → ${b.chat_access}`);
  }
  if ("stale_nudge_days" in b) {
    const n = Number(b.stale_nudge_days);
    if (!Number.isInteger(n) || n < 1 || n > 30) return fail("Check-in days must be between 1 and 30");
    rows.push({ key: "stale_nudge_days", value: n });
    changes.push(`quiet-task check-in → ${n} working days`);
  }
  if ("standup_on" in b) {
    if (typeof b.standup_on !== "boolean") return fail("Invalid standup setting");
    rows.push({ key: "standup_on", value: b.standup_on });
    changes.push(`standup → ${b.standup_on ? "on" : "off"}`);
  }
  if (!rows.length) return fail("Nothing to update");

  const { error } = await getSupabase().from("app_settings").upsert(rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })), { onConflict: "key" });
  if (error) return serverError(error);
  invalidateSettingsCache();
  after(() => logActivity({ action: "settings.update", entityType: "settings", summary: `Updated settings (${changes.join(", ")})` }));
  return ok({ settings: await getSettings() });
}

export const GET = withErrors(handleGET);
export const PATCH = withErrors(handlePATCH);
