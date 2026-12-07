import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, ok, readJsonObject, withErrors } from "@/lib/api";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { broadcast, cachedAccess, memberIds, chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** "…is typing": sent at most every few seconds while someone types; the others see it for 6 s. */
async function handlePOST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const { id } = await params;
  if (!isUuid(id)) return fail("Chat not found", 404);
  if (rateLimitedLocal(u.uid, "chat-typing", 30, 60)) return ok(); // quietly: a typing hint is never worth an error
  const [found, b] = await Promise.all([cachedAccess(u.uid, id), readJsonObject(req)]);
  if (!found) return fail("Chat not found", 404);
  const others = (found.ctx ? found.ctx.members.map((m) => m.id) : await memberIds(id)).filter((m) => m !== u.uid);
  await broadcast(others, { type: "typing", chat_id: id, seq: 0, user_id: u.uid, parent_id: isUuid(b.parent_id) ? (b.parent_id as string) : null });
  return ok();
}

export const POST = withErrors(handlePOST);
