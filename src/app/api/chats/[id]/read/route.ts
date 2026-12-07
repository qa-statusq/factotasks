import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { getSupabase } from "@/lib/supabase";
import { fail, serverError, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { broadcast } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** Read up to {seq} (only ever forward). The person's other tabs and devices clear their badge at once. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  const b = await readJsonObject(req);
  const seq = Number(b.seq);
  if (!Number.isInteger(seq) || seq < 0) return fail("Invalid position");
  const { data, error } = await getSupabase().rpc("chat_mark_read", { p_chat: id, p_user: u.uid, p_seq: seq });
  if (error) return serverError(error);
  if (data == null) return fail("Chat not found", 404);
  await broadcast([u.uid], { type: "read", chat_id: id, seq: Number(data) });
  return NextResponse.json({ seq: Number(data) });
}

export const POST = withErrors(handlePOST);
