import { NextRequest, NextResponse } from "next/server";
import { chatGate } from "@/lib/chat/server";
import { requireAccessUser } from "@/lib/guard";
import { serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { rateLimitedLocal } from "@/lib/rate-limit";
import type { ChatTaskCard } from "@/lib/chat/types";
import type { TaskCard } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * The live cards for T-numbers written in chat messages (?n=12,40). Only tasks the caller may
 * see come back — anyone else gets nothing for that number, so the message shows plain "T-12".
 */
async function handleGET(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const nums = [...new Set((req.nextUrl.searchParams.get("n") ?? "").split(",").map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0 && n < 1e8))].slice(0, 60);
  if (!nums.length) return NextResponse.json({ cards: [] });
  const limited = rateLimitedLocal(u.uid, "chat-task-cards", 60, 60);
  if (limited) return limited;
  const sb = getSupabase();
  const { data, error } = await sb.from("tasks").select("id, number, task_card").in("number", nums);
  if (error) return serverError(error);
  let rows = (data ?? []) as { id: string; number: number; task_card: TaskCard }[];
  if (u.role !== "admin" && rows.length) {
    // The visibility rule lives in SQL (task_visible): one check per task, all at once; a failed check hides it.
    const seen = await Promise.all(rows.map((r) => sb.rpc("task_visible", { p_task: r.id, p_user: u.uid }).then((x) => x.data === true, () => false)));
    rows = rows.filter((_, i) => seen[i]);
  }
  const cards: ChatTaskCard[] = rows.map(({ task_card: t }) => ({
    id: t.id,
    number: t.number,
    title: t.title,
    status: t.status,
    requested_status: t.requested_status ?? null,
    priority: t.priority,
    due_date: t.due_date,
    app: t.app ? { name: t.app.name, color: t.app.color, icon_url: t.app.icon_url ?? null } : null,
    assignees: (t.assignees ?? []).slice(0, 6).map((a) => ({ id: a.id, name: a.name, first_name: a.first_name, last_name: a.last_name, color: a.color })),
  }));
  return NextResponse.json({ cards }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = withErrors(handleGET);
