import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { rateLimited } from "@/lib/rate-limit";
import { pushToUsers } from "@/lib/push";
import { withErrors } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * Send a test notification to every device of the caller — the Profile
 * screen's "Send test" button (admins). Answers how many devices the push service
 * accepted it for, so a silent device can be told apart from a silent server.
 */
async function handlePOST() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  if (u.role !== "admin") return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  const limited = await rateLimited(u.uid, "push-test", 5, 60);
  if (limited) return limited;
  const r = await pushToUsers([u.uid], { title: "FactoTasks", body: "Test notification — this device will be told when something needs you.", url: "/notifications", tag: "push-test", always: true });
  return NextResponse.json(r);
}

export const POST = withErrors(handlePOST);
