import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, memberJson, withErrors } from "@/lib/api";
import { listReleaseRequests } from "@/lib/release-requests";

export const dynamic = "force-dynamic";

/** Admins: every member's new version / task-list change waiting for approval, in full. */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return fail("Admin access required", 403);
  return memberJson(u, { requests: await listReleaseRequests() });
}

export const GET = withErrors(handleGET);
