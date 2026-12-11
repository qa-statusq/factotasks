import { NextRequest, NextResponse, after } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { broadcast, cachedMemberIds, chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * Read up to {seq} (only ever forward). The person's other tabs and devices clear their badge at once, and
 * the others in the chat see "Seen".
 */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const b = await readJsonObject(req);
  const seq = Number(b.seq);
  if (!Number.isSafeInteger(seq) || seq < 0) return fail("Invalid position"); // 1e20 would overflow the database bigint
  const { data, error } = await getSupabase().rpc("chat_mark_read", { p_chat: id, p_user: u.uid, p_seq: seq });
  if (error) return serverError(error);
  if (data == null) return fail("Chat not found", 404);
  after(async () => broadcast(await cachedMemberIds(id), { type: "read", chat_id: id, seq: Number(data), user_id: u.uid, at: new Date().toISOString() }));
  return NextResponse.json({ seq: Number(data) });
}

export const POST = withErrors(handlePOST);
