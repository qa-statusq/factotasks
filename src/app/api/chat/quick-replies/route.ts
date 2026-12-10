import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { chatGate } from "@/lib/chat/server";
import { cleanQuickReplies, DEFAULT_QUICK_REPLIES } from "@/lib/chat/quick-replies";

export const dynamic = "force-dynamic";

/** "That table does not exist yet" (059 not applied). */
const isMissingSchema = (e: unknown) => ["PGRST205", "42P01", "PGRST204", "42703"].includes((e as { code?: string } | null)?.code ?? "");

/**
 * My quick replies (chat composer). GET → {replies, saved}; PUT {replies} saves the whole list (order kept).
 * No row yet = the built-in defaults. Without migration 059: {off: true} and the browser keeps them locally.
 */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { data, error } = await getSupabase().from("chat_quick_replies").select("replies").eq("user_id", u.uid).maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return NextResponse.json({ off: true, replies: DEFAULT_QUICK_REPLIES });
    return serverError(error);
  }
  const replies = data ? (cleanQuickReplies(data.replies) ?? []) : [...DEFAULT_QUICK_REPLIES];
  return NextResponse.json({ replies, saved: !!data }, { headers: { "cache-control": "private, no-store" } });
}

async function handlePUT(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const limited = rateLimitedLocal(u.uid, "chat-quick-replies", 30, 60);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const replies = cleanQuickReplies(b.replies);
  if (!replies) return fail("Send the list of replies");
  const { error } = await getSupabase()
    .from("chat_quick_replies")
    .upsert({ user_id: u.uid, replies, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) {
    if (isMissingSchema(error)) return NextResponse.json({ off: true, replies });
    return serverError(error);
  }
  return NextResponse.json({ replies });
}

export const GET = withErrors(handleGET);
export const PUT = withErrors(handlePUT);
