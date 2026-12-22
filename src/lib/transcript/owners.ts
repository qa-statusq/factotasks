import { normName, splitNames } from "@/lib/person-match";
import type { TranscriptActionItem } from "@/lib/types";

/**
 * Who an action item is for — only when the recording really says so. The AI can't recognise voices, and
 * asked "who?" it fills in whoever it saw first (every owner of the first 13 meetings was the same
 * person). So it must quote the words that gave the task to someone (`owner_said`), and an owner stays
 * only when that quote names them. Items saved before the quote existed show no owner.
 */

const letters = (s: string) => normName(s).split(" ").filter(Boolean);

/** One letter changed, added or missing ("kashis" ~ "kashish"). */
function nearly(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let x = a.length - 1;
  let y = b.length - 1;
  while (x >= i && y >= i && a[x] === b[y]) {
    x--;
    y--;
  }
  return x - i <= 0 && y - i <= 0;
}

/** Do the quoted words name this person — their first name, or the full name ("Kishanbhai, tame joi lejo")? */
export function saidName(said: string | null | undefined, person: string): boolean {
  const first = letters(person)[0];
  if (!said || !first) return false;
  // normName drops "bhai / ben" only at the end of the whole text: take each word on its own.
  return said.split(/[\s,.;:!?()"“”'’/-]+/).some((w) => letters(w).some((x) => nearly(x, first)));
}

/** "A, B" → only the people the quote names; null when none. */
export function heardOwners(owner: string | null | undefined, said: string | null | undefined): string | null {
  return splitNames(owner ?? "").filter((p) => saidName(said, p)).join(", ") || null;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * "Asha Patel will release the build." → "Release the build." The owner has its own place; the sentence
 * says what to do. Every sentence that starts that way ("Asha will now track the ticket.") is put right.
 */
export function withoutOwner(text: string, owner: string | null | undefined): string {
  const names = splitNames(owner ?? "").flatMap((n) => [n.trim(), n.trim().split(/\s+/)[0]]).filter((n) => n.length >= 2);
  if (!names.length || !text) return text;
  const one = `(?:${[...new Set(names)].sort((a, b) => b.length - a.length).map(esc).join("|")})(?:\\s?(?:bhai|ben|sir))?`;
  const re = new RegExp(`(^|[.!?]\\s+|\\n)${one}(?:(?:\\s*,\\s*|\\s+and\\s+)${one})*\\s+(?:will|needs? to|has to|have to|should|must|is going to|to)\\s+(?!be\\b|not\\b)(?:now\\s+|then\\s+|also\\s+)?(\\p{L})`, "giu");
  return text.replace(re, (_m, before: string, letter: string) => before + letter.toUpperCase());
}

/**
 * Who said it, on the time index. Voices can't be recognised: every name written there was the same guess as
 * the owners (246 of 251 were one person), so only a spoken form of address ("Sir") is kept.
 */
export function heardSpeaker(who: string | null | undefined): string | null {
  const w = (who ?? "").trim();
  return /^(sir|madam|ma'?am|boss)$/i.test(w) ? w : null;
}

/** A saved item as everyone reads it: no name in the sentence, an owner only when it was heard. */
export function readItem<T extends Pick<TranscriptActionItem, "text" | "owner"> & { description?: string | null; owner_said?: string | null }>(a: T): T {
  return {
    ...a,
    text: withoutOwner(a.text, a.owner),
    ...(a.description ? { description: withoutOwner(a.description, a.owner) } : {}),
    owner: heardOwners(a.owner, a.owner_said),
  };
}
