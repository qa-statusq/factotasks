import { createHash } from "node:crypto";
import type { SessionUser } from "@/lib/auth";
import { GeminiError, geminiConfigured } from "@/lib/gemini";
import { quickJson } from "@/lib/gemini-quick";
import { memberTaskFilter } from "@/lib/ask-run";
import { getSupabase } from "@/lib/supabase";
import { visibleAppIds } from "@/lib/visibility";
import type { TaskCard } from "@/lib/types";
import { DUP_CLOSED_DAYS, DUP_SCHEMA, DUP_SYSTEM, cleanMatches, dupPrompt, sameByWords, shortlist, toSame, type NewTask, type SameTask } from "@/lib/task-dup";

const PAGE = 1000;
/** Up to this many tasks the AI reads every title (it finds other words for the same thing); above it, only the nearest ones. */
const ALL_TITLES = 200;
/** Few items a call: with a long list the lighter models start mixing up the numbers. */
const PER_CALL = 5;

/** Open tasks and those done in the last 30 days that THIS person may see (the Tasks list's rule): never a hint about a task they can't open. */
async function visiblePool(u: SessionUser): Promise<TaskCard[]> {
  const sb = getSupabase();
  const apps = u.role === "admin" ? null : ((await visibleAppIds(u)) ?? []);
  const since = new Date(Date.now() - DUP_CLOSED_DAYS * 86_400_000).toISOString();
  const pool: TaskCard[] = [];
  for (let from = 0; from < 3 * PAGE; from += PAGE) {
    let q = sb.from("tasks").select("task_card").neq("status", "cancelled").or(`status.neq.done,completed_at.gte.${since}`);
    if (apps) q = q.or(memberTaskFilter(u.uid, apps));
    const { data, error } = await q.order("updated_at", { ascending: false }).order("id").range(from, from + PAGE - 1);
    if (error) throw error;
    pool.push(...((data ?? []) as unknown as { task_card: TaskCard }[]).map((r) => r.task_card));
    if ((data ?? []).length < PAGE) break;
  }
  return pool;
}

const cache = new Map<string, { at: number; found: (SameTask | null)[] }>();

/**
 * For each new task: the existing one that is already the same work, or null. The AI judges the meaning;
 * if it is busy, slow or not set up only near-identical titles count. Never throws for the AI's sake —
 * a check that can't be made must not stop anyone from adding a task.
 */
export async function findSame(u: SessionUser, items: NewTask[], waitMs = 9_000): Promise<(SameTask | null)[]> {
  if (!items.length) return [];
  const pool = await visiblePool(u);
  if (!pool.length) return items.map(() => null);
  const key = createHash("sha1").update(JSON.stringify([u.uid, u.role, items, pool.map((t) => [t.number, t.title, t.status])])).digest("hex");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.found;

  const byWords = (xs: NewTask[]) => xs.map((x) => sameByWords(x, pool));
  if (!geminiConfigured()) return byWords(items).map((t) => (t ? toSame(t) : null));
  const names = new Map<string, string>();
  for (const t of pool) for (const a of [...(t.targets ?? []).map((x) => x.app), ...(t.general_apps ?? [])]) names.set(a.id, a.name);
  let sure = true;
  const parts: NewTask[][] = [];
  for (let i = 0; i < items.length; i += PER_CALL) parts.push(items.slice(i, i + PER_CALL));
  const found = await Promise.all(
    parts.map(async (part, n) => {
      const near = new Set(part.flatMap((x) => shortlist(x, pool)).map((t) => t.number));
      const shown = pool.length <= ALL_TITLES ? pool : pool.filter((t) => near.has(t.number));
      if (!shown.length) return part.map(() => null);
      try {
        const raw = await quickJson<unknown>([{ text: dupPrompt(part, shown, near, (id) => names.get(id)) }], {
          system: DUP_SYSTEM,
          schema: DUP_SCHEMA,
          temperature: 0,
          maxOutputTokens: 4096,
          // One stuck model must not eat the whole wait: the next one gets its turn.
          attemptMs: Math.max(4_000, Math.round(waitMs * 0.4)),
          minLeftMs: 2_000,
          startKey: n,
          deadline: Date.now() + waitMs,
        }, part.length === 1 ? 1_800 : 4_000);
        return cleanMatches(raw, part, shown);
      } catch (e) {
        if (!(e instanceof GeminiError)) throw e;
        console.warn("[same-task] AI unavailable, comparing titles only:", e.status, e.message);
        sure = false;
        return byWords(part);
      }
    }),
  );
  const out = found.flat().map((t) => (t ? toSame(t) : null));
  if (sure) {
    if (cache.size > 300) cache.clear();
    cache.set(key, { at: Date.now(), found: out });
  }
  return out;
}

