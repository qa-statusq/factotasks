import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { ok, fail, serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { mailReady } from "@/lib/mail";
import { isEmail, sendReleaseMail } from "@/lib/release-mail";

export const dynamic = "force-dynamic";

/** Whether this version's release email went out, to how many, or why not (admins). */
async function handleGET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const { id } = await params;
  if (!isUuid(id)) return fail("Version not found", 404);
  const { data, error } = await getSupabase().from("releases").select("status, marked_released_at, mail_sent_at, mail_sent_to, mail_tries, mail_error, mail_claim, app:apps(release_mail_on, release_mail_to)").eq("id", id).maybeSingle();
  if (error) return /mail_|column/.test(error.message) ? ok({ schema: false }) : serverError(error);
  if (!data) return fail("Version not found", 404);
  const app = (Array.isArray(data.app) ? data.app[0] : data.app) as { release_mail_on: boolean; release_mail_to: string[] | null } | null;
  return ok({
    schema: true,
    ready: mailReady(),
    released: data.status === "released",
    recent: !!data.marked_released_at && Date.now() - Date.parse(data.marked_released_at as string) < 24 * 3600_000,
    on: app?.release_mail_on !== false,
    list: (app?.release_mail_to ?? []).filter(isEmail).length,
    sent_at: data.mail_sent_at,
    sent_to: data.mail_sent_to,
    tries: data.mail_tries,
    error: data.mail_error,
    // A send that started over 5 minutes ago and never finished: it may or may not have arrived.
    cut_off: !!data.mail_claim && Date.now() - Date.parse(data.mail_claim as string) > 5 * 60_000,
    // The server dropped the line after taking the message: it may have arrived.
    maybe_sent: !data.mail_sent_at && /may have arrived/.test((data.mail_error as string | null) ?? ""),
  });
}

/** Send again (or now, after a failure) to the app's current list. */
async function handlePOST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAdmin();
  if (denied) return denied;
  const { id } = await params;
  if (!isUuid(id)) return fail("Version not found", 404);
  const out = await sendReleaseMail(id, { force: true });
  if ("error" in out) return fail(out.error, 502);
  if ("skipped" in out) return fail(out.skipped, 409);
  return ok({ sent: out.sent });
}

export const GET = withErrors(handleGET);
export const POST = withErrors(handlePOST);
