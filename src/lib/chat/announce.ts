import { getSupabase } from "@/lib/supabase";
import { broadcast, memberIds } from "@/lib/chat/server";

/**
 * A line from the panel in an app's group chat (e.g. "InOut 3.4.1 is live on Android"). Best effort:
 * no group (app without chat, archived) or any failure is ignored — the caller's work is already done.
 */
export async function announceInAppChat(appId: string, body: string): Promise<void> {
  try {
    const sb = getSupabase();
    const { data } = await sb.from("chats").select("id").eq("app_id", appId).is("archived_at", null).maybeSingle();
    if (!data?.id) return;
    const { error } = await sb.rpc("chat_system", { p_chat: data.id, p_body: body.slice(0, 400) });
    if (error) throw error;
    await broadcast(await memberIds(data.id as string), { type: "chat", chat_id: data.id as string, seq: 0 });
  } catch (e) {
    console.error("[chat] app announcement failed:", e);
  }
}
