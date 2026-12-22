import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, readJsonObject, withErrors } from "@/lib/api";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { LIMITS, TITLE_INPUT_MAX } from "@/lib/domain";
import { isUuid } from "@/lib/validate";
import { DUP_MAX_ITEMS, type NewTask } from "@/lib/task-dup";
import { findSame } from "@/lib/task-dup-run";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * "Is this already a task?" Body: { items: [{ title, description?, app_ids? }] } → { matches: (task | null)[] },
 * one per item. Only among tasks the asker may open. Nothing is saved.
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const limited = rateLimitedLocal(u.uid, "task-similar", 40, 600);
  if (limited) return limited;
  const b = await readJsonObject(req);
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > DUP_MAX_ITEMS) return fail("Nothing to compare");
  const items: NewTask[] = b.items.map((x: Record<string, unknown> | null) => ({
    title: typeof x?.title === "string" ? x.title.trim().slice(0, TITLE_INPUT_MAX) : "",
    description: typeof x?.description === "string" ? x.description.trim().slice(0, LIMITS.description) : "",
    app_ids: Array.isArray(x?.app_ids) ? x.app_ids.filter((a): a is string => typeof a === "string" && isUuid(a)).slice(0, 20) : [],
  }));
  // One task being typed: the person is waiting. A whole list may take a little longer.
  return memberJson(u, { matches: await findSame(u, items, items.length === 1 ? 9_000 : 22_000) });
}

export const POST = withErrors(handlePOST);
