/**
 * Zoho task IDs on tasks (063 tasks.zoho_ids): optional, several per task, e.g. "FH-T245". People type
 * the ID or paste the Zoho link; the panel keeps just the ID. Shared by the task routes, the task form,
 * voice / paste-notes drafts, search and the release email. No network: Zoho is never called.
 */

export const ZOHO_MAX = 10;
const ID_MAX = 40;

/** A Zoho Projects task key: project prefix + "-T" + number (FH-T245). Never our own T-123. */
const KEY = /\b([A-Z][A-Z0-9]{0,11}-T\d{1,9})\b/i;

/** One typed or pasted value → the ID to keep, or null when it can't be one. */
export function zohoIdOf(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  const key = KEY.exec(v);
  if (key) return key[1].toUpperCase();
  if (/^https?:\/\//i.test(v)) {
    // A link without a key in it: the task's own number is the last long run of digits.
    const nums = v.match(/\d{6,}/g);
    return nums ? nums[nums.length - 1] : null;
  }
  const plain = v.replace(/^#/, "");
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(plain) && plain.length <= ID_MAX ? plain.toUpperCase() : null;
}

/** Typed / sent values (array or one comma-separated string) → cleaned IDs, or the first bad value. */
export function parseZohoIds(input: unknown): { ids: string[] } | { error: string } {
  const parts = (Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,\n]+/) : input == null ? [] : [input])
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim())
    .filter(Boolean);
  const ids: string[] = [];
  for (const p of parts) {
    const id = zohoIdOf(p);
    if (!id) return { error: `“${p.slice(0, 60)}” isn't a Zoho task ID` };
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > ZOHO_MAX) return { error: `Up to ${ZOHO_MAX} Zoho task IDs` };
  return { ids };
}

/**
 * Zoho IDs written in free text (paste notes, a chat message): "Zoho FH-T245", "zoho: 12345678",
 * "zoho id - FH-T9", or a bare key like FH-T245. Our own task numbers (T-123) never count.
 */
export function zohoIdsIn(text: string): string[] {
  const out: string[] = [];
  const add = (id: string | null) => {
    if (id && !out.includes(id) && out.length < ZOHO_MAX) out.push(id);
  };
  for (const m of text.matchAll(/\bzoho(?:\s*task)?(?:\s*id)?\s*[:#-]?\s*([A-Za-z][A-Za-z0-9]{0,11}-T\d{1,9}|\d{3,})/gi)) add(zohoIdOf(m[1]));
  for (const m of text.matchAll(/\b[A-Z][A-Z0-9]{0,11}-T\d{1,9}\b/g)) add(m[0].toUpperCase());
  return out;
}

/** A search box / Ask question that is just a Zoho key (FH-T245) → that key. */
export function zohoQuery(text: string): string | null {
  const m = /^\s*(?:zoho\s*)?([A-Z][A-Z0-9]{0,11}-T\d{1,9})\s*$/i.exec(text);
  return m ? m[1].toUpperCase() : null;
}
