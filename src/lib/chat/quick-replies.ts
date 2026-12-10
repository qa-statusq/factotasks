/** Quick replies in the chat composer: each person's own short answers (059 `chat_quick_replies`). Pure. */

export const QUICK_REPLY_LIMITS = { count: 20, chars: 200 } as const;

/** What everyone starts with (until they change the list). */
export const DEFAULT_QUICK_REPLIES: readonly string[] = ["On it", "Done ✅", "Checked, works fine", "Will check and update", "Please share the build", "ETA today EOD"];

/** A list as sent or stored, made safe: strings only, trimmed, no blanks or repeats, capped. null = not a list. */
export function cleanQuickReplies(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const s = v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim().slice(0, QUICK_REPLY_LIMITS.chars);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= QUICK_REPLY_LIMITS.count) break;
  }
  return out;
}
