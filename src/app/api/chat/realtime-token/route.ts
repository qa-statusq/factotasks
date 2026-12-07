import { NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { withErrors } from "@/lib/api";
import { realtimeToken } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** A one-hour pass to the person's own live chat channel (null when live delivery isn't set up: the page polls). */
async function handleGET() {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  return NextResponse.json({ realtime: await realtimeToken(u.uid) });
}

export const GET = withErrors(handleGET);
