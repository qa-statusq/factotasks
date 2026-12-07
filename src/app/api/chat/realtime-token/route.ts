import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { withErrors } from "@/lib/api";
import { realtimeToken, chatGate } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** A one-hour pass to the person's own live chat channel (null when live delivery isn't set up: the page polls). */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  return NextResponse.json({ realtime: await realtimeToken(u.uid) });
}

export const GET = withErrors(handleGET);
