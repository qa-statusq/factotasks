/**
 * Names the AI heard or read ("Kishanbhai", "Sanket", "Neel Pandya") → people of the team, the same way
 * everywhere (recording action items, spoken / pasted tasks): exact name first, else a first name only
 * when exactly ONE person has it — a name that could be two people is never guessed.
 */

/** Lower case, letters only, without the respect words said with names ("bhai", "ben", "sir"…). */
export const normName = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\s]/gu, " ")
    .replace(/\b(bhai|ben|sir|madam|mam|ji)\b/g, " ")
    .replace(/(bhai|ben)$/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** One name → the one matching person (as written in `people`), or null. */
export function matchPerson(raw: string, people: string[]): string | null {
  const n = normName(raw);
  if (!n) return null;
  const exact = people.find((p) => normName(p) === n);
  if (exact) return exact;
  // "Kishan" / "Kishanbhai" → the only person whose first name is Kishan.
  const first = n.split(" ")[0];
  const byFirst = people.filter((p) => normName(p).split(" ")[0] === first);
  if (byFirst.length === 1 && (n === first || normName(byFirst[0]).startsWith(n))) return byFirst[0];
  return null;
}

/** "Sanket, Kashish & Neel Pandya" / "Riya and Jay" / "A/B" → the separate names. */
export function splitNames(raw: string): string[] {
  return raw
    .split(/\s*(?:,|;|&|\/|\+|\band\b|\bane\b|\baur\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Several names (a list or one string with separators) → the matching people, each once, in order. */
export function matchPeople(raw: unknown, people: string[], max = 10): string[] {
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => (typeof v === "string" ? splitNames(v) : []));
  const out: string[] = [];
  for (const p of parts) {
    const hit = matchPerson(p, people);
    if (hit && !out.includes(hit)) out.push(hit);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Names written at the END of a line after a dash ("Fix the login crash - Sanket, Kashish, Neel Pandya"):
 * the usual way notes say who a task is for. Only counted when EVERY name there is a person of the team,
 * so a dash in ordinary text ("Monthly report - overtime column") is never taken for names.
 */
export function trailingOwners(line: string, people: string[]): string[] {
  const m = /\s[-–—:]\s*([^-–—:]+)$/.exec(line.trim());
  if (!m) return [];
  const names = splitNames(m[1]);
  if (!names.length || names.length > 10) return [];
  const hits = names.map((n) => matchPerson(n, people));
  return hits.every(Boolean) ? [...new Set(hits as string[])] : [];
}
