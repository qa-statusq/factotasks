import { getSupabase } from "@/lib/supabase";
import { broadcast, memberIds, pushPanelPost } from "@/lib/chat/server";

/** Without migration 058 the T-numbers are dropped and the plain chat_system line is written. */
let tasksRpcOffUntil = 0;

/**
 * A line from the panel in an app's group chat (e.g. "InOut 3.4.1 is live on Android"). Best effort:
 * no group (app without chat, archived) or any failure is ignored — the caller's work is already done.
 * `max` caps the body (400 by default; the weekly digest and release notes need more, up to 4000).
 * `tasks`: T-numbers the line names (stored on the message for task cards; 058).
 * `push`: tell the group's people on their devices (their chat settings decide); `except` = told already.
 */
export async function announceInAppChat(appId: string, body: string, opts: { max?: number; tasks?: number[]; push?: { title: string; body: string; tag?: string }; except?: string[] } = {}): Promise<boolean> {
  try {
    const sb = getSupabase();
    const { data } = await sb.from("chats").select("id").eq("app_id", appId).is("archived_at", null).maybeSingle();
    if (!data?.id) return false;
    const text = body.slice(0, Math.min(4000, Math.max(1, opts.max ?? 400)));
    let posted = false;
    if (opts.tasks?.length && Date.now() >= tasksRpcOffUntil) {
      const { error } = await sb.rpc("chat_system_tasks", { p_chat: data.id, p_body: text, p_tasks: opts.tasks.slice(0, 20) });
      if (!error) posted = true;
      else if ((error as { code?: string }).code === "PGRST202") tasksRpcOffUntil = Date.now() + 10 * 60_000;
      else throw error;
    }
    if (!posted) {
      const { error } = await sb.rpc("chat_system", { p_chat: data.id, p_body: text });
      if (error) throw error;
    }
    await broadcast(await memberIds(data.id as string), { type: "chat", chat_id: data.id as string, seq: 0 });
    if (opts.push) await pushPanelPost(data.id as string, opts.push, opts.except);
    return true;
  } catch (e) {
    console.error("[chat] app announcement failed:", e);
    return false;
  }
}
