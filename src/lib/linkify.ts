/** Plain text cut into its links, T-numbers and marked words (components/ui/rich-text.tsx draws them). */
export type TextPart = { kind: "text" | "task" | "mark"; text: string } | { kind: "url"; text: string; href: string };

const URL = String.raw`((?:https?:\/\/|\bwww\.(?=[^\s.]+\.))[^\s<>"')\]]+)|(\bT-\d+\b)`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function splitText(text: string, marks: string[] = []): TextPart[] {
  const words = marks.filter(Boolean).map(escapeRe).sort((a, b) => b.length - a.length);
  const re = new RegExp(words.length ? `${URL}|((?:${words.join("|")})(?![\\p{L}\\p{N}]))` : URL, "gu");
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    // Trailing punctuation belongs to the sentence, not the link.
    const tok = m[1] ? m[0].replace(/[.,;:!?]+$/, "") : m[0];
    if (m.index > last) parts.push({ kind: "text", text: text.slice(last, m.index) });
    parts.push(m[1] ? { kind: "url", text: tok, href: /^www\./.test(tok) ? `https://${tok}` : tok } : { kind: m[2] ? "task" : "mark", text: tok });
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

const NAMES: [RegExp, string][] = [
  [/^docs\.google\.com\/document\//, "Google Doc"],
  [/^docs\.google\.com\/spreadsheets\//, "Google Sheet"],
  [/^docs\.google\.com\/presentation\//, "Google Slides"],
  [/^docs\.google\.com\/forms\//, "Google Form"],
  [/^play\.google\.com\/store\//, "Google Play page"],
  [/^apps\.apple\.com\//, "App Store page"],
  [/^(www\.)?figma\.com\//, "Figma file"],
];

/** A link's name where space is tight: what it opens when that is known, a short address as it is, else the site. */
export function linkName(href: string): string {
  const bare = href.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const known = NAMES.find(([re]) => re.test(bare));
  if (known) return known[1];
  return bare.length <= 36 ? bare : bare.split(/[/?#]/)[0];
}
