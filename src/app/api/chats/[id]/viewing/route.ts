import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, ok, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { chatForUser, chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** The chat is open in front ({on:true}, renewed every 30 s) or not ({on:false}): no push while it is. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const b = await readJsonObject(req);
  const sb = getSupabase();
  if (!b.on) {
    await sb.from("chat_viewing").delete().eq("user_id", u.uid).eq("chat_id", id);
    return ok();
  }
  if (!(await chatForUser(u.uid, id))) return fail("Chat not found", 404);
  const { error } = await sb.from("chat_viewing").upsert({ user_id: u.uid, chat_id: id, until: new Date(Date.now() + 45_000).toISOString() });
  if (error) return serverError(error);
  return ok();
}

export const POST = withErrors(handlePOST);
