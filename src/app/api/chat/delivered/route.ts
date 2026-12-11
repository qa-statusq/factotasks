import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { serverError, readJsonObject, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { broadcast, chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * This device received these chats up to these numbers: {marks: [{chat_id, seq}]} (batched by the browser).
 * Only forward, only chats the person is in. The people whose messages just arrived get a "delivered"
 * event (their single tick turns double). Before 054: {off: true}, and the browser stops asking.
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const limited = rateLimitedLocal(u.uid, "chat-delivered", 60, 60);
  if (limited) return limited;
  const b = await readJsonObject(req);
  const best = new Map<string, number>();
  for (const x of Array.isArray(b.marks) ? b.marks.slice(0, 200) : []) {
    const m = x as { chat_id?: unknown; seq?: unknown };
    const seq = Number(m.seq);
    if (isUuid(m.chat_id) && Number.isSafeInteger(seq) && seq > 0) best.set(m.chat_id as string, Math.max(best.get(m.chat_id as string) ?? 0, seq));
  }
  if (!best.size) return NextResponse.json({ moved: 0 });
  const { data, error } = await getSupabase().rpc("chat_mark_delivered", { p_user: u.uid, p_chats: [...best.keys()], p_seqs: [...best.values()] });
  if (error) {
    if ((error as { code?: string }).code === "PGRST202") return NextResponse.json({ off: true });
    return serverError(error);
  }
  const moved = (data ?? []) as { chat_id: string; seq: number; senders: string[] }[];
  if (moved.length) {
    const at = new Date().toISOString();
    after(() => Promise.all(moved.filter((m) => m.senders.length).map((m) => broadcast(m.senders, { type: "delivered", chat_id: m.chat_id, seq: Number(m.seq), user_id: u.uid, at }))));
  }
  return NextResponse.json({ moved: moved.length });
}

export const POST = withErrors(handlePOST);
