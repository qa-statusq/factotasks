import type { TaskCard } from "./types";

/**
 * Does a recording's action item look like a task already on the meeting? Word overlap: at least
 * half of the item's meaningful words appear in a task's title + description. Shared by the
 * meeting page ("Looks added") and the MOM ("action items not added as tasks"), so both agree.
 */
const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "will",
  "should",
  "have",
  "app",
  "add",
  "make",
  "create",
  "new",
  "all",
  "are",
  "our",
  "use",
]);
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
export function likelyTask<T extends Pick<TaskCard, "title" | "description">>(item: { text: string }, tasks: T[]): T | null {
  const a = words(item.text);
  if (!a.size) return null;
  let best: { t: T; s: number } | null = null;
  for (const t of tasks) {
    const b = words(`${t.title} ${t.description ?? ""}`);
    let hit = 0;
    for (const w of a) if (b.has(w)) hit++;
    const s = hit / a.size;
    if (s >= 0.5 && (!best || s > best.s)) best = { t, s };
  }
  return best?.t ?? null;
}
