import { getSupabase } from "@/lib/supabase";
import { deleteFile, driveConfigured } from "@/lib/google-drive";
import { CHAT_LIMITS } from "@/lib/chat/types";

/**
 * Chat keeps 3 months: messages older than that go every night (with their files, reactions and
 * replies), plus files that were picked but never sent. Batches of 500 until done or `budgetMs` is used;
 * the storage files are deleted after their rows. Returns how many messages went.
 */
export async function trimChat(budgetMs = 15_000): Promise<number> {
  const sb = getSupabase();
  const until = Date.now() + budgetMs;
  let total = 0;
  for (let round = 0; round < 40 && Date.now() < until; round++) {
    const { data, error } = await sb.rpc("chat_trim", { p_days: CHAT_LIMITS.retentionDays, p_batch: 500 });
    if (error) throw error;
    const r = data as { deleted: number; files: string[] };
    total += r.deleted;
    if (driveConfigured() && r.files.length) {
      const queue = [...r.files];
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let f = queue.shift(); f; f = queue.shift()) await deleteFile(f).catch(() => undefined);
      }));
    }
    if (r.deleted < 500) break;
  }
  // (054) Delivered / read times go with the messages they describe (a missing table before 054 is fine).
  await sb.from("chat_receipts").delete().lt("at", new Date(Date.now() - CHAT_LIMITS.retentionDays * 86_400_000).toISOString());
  return total;
}
