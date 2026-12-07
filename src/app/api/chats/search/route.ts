import { NextRequest, NextResponse } from "next/server";
import { chatGate } from "@/lib/chat/server";
import { requireAccessUser } from "@/lib/guard";
import { serverError, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimited } from "@/lib/rate-limit";
import { getSupabase } from "@/lib/supabase";

export const dynamic = "force-dynamic";

/** Search your chats (?q=, optional ?chat=<id>): every word must appear; newest first, up to 40. */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const limited = await rateLimited(u.uid, "chat-search", 60, 60);
  if (limited) return limited;
  const sp = new URL(req.url).searchParams;
  const q = (sp.get("q") ?? "").trim().slice(0, 200);
  if (q.length < 2) return NextResponse.json({ results: [] });
  const chat = sp.get("chat");
  const { data, error } = await getSupabase().rpc("chat_search", { p_user: u.uid, p_q: q, p_chat: isUuid(chat) ? chat : null, p_limit: 40 });
  if (error) return serverError(error);
  return NextResponse.json({ results: data ?? [] });
}

export const GET = withErrors(handleGET);
