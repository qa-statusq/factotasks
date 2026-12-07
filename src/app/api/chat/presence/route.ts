import { NextResponse } from "next/server";
import { chatGate } from "@/lib/chat/server";
import { requireAccessUser } from "@/lib/guard";
import { ok, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/** "Last seen": a quiet heartbeat every couple of minutes while the panel is open in front. */
async function handlePOST() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  await getSupabase().from("users").update({ last_seen_at: new Date().toISOString() }).eq("id", u.uid);
  return ok();
}

export const POST = withErrors(handlePOST);
