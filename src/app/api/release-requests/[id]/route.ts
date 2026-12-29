import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, memberJson, withErrors } from "@/lib/api";
import { cleanText, isUuid } from "@/lib/validate";
import { LIMITS } from "@/lib/domain";
import { decideReleaseRequest, Conflict } from "@/lib/release-requests";

export const dynamic = "force-dynamic";

/** Body: { action: "approve" | "reject" | "withdraw", note? }. approve / reject: admins; withdraw: the member who asked. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Request not found", 404);
  const b = await readJsonObject(req);
  const action = b.action;
  if (action !== "approve" && action !== "reject" && action !== "withdraw") return fail("Invalid action");
  try {
    const out = await decideReleaseRequest(u, id, action, cleanText(b.note, LIMITS.note) || null, b.seen);
    return memberJson(u, out);
  } catch (e) {
    if (e instanceof Conflict) return fail(e.message, 409);
    const status = (e as { status?: number }).status;
    if (status === 403) return fail((e as Error).message, 403);
    throw e;
  }
}

export const POST = withErrors(handlePOST);
