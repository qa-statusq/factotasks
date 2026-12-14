import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, withErrors } from "@/lib/api";
import { listTaskEdits } from "@/lib/task-edits";

export const dynamic = "force-dynamic";

/** Admins: every member's task edit waiting for approval, old → new per field. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Admin access required", 403);
  return memberJson(u, { edits: await listTaskEdits() });
}

export const GET = withErrors(handleGET);
