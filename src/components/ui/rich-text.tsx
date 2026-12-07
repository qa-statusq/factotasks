import Link from "next/link";
import { Fragment } from "react";
import { cn } from "@/lib/cn";

const URL_RE = /(https?:\/\/[^\s<>"')\]]+)|(\bT-\d+\b)/g;

/**
 * Plain text, rendered well: paragraphs preserved, long strings wrapped,
 * http(s) links clickable (new tab, no referrer) and T-123 references linked
 * to their task. No markdown engine — nothing to sanitise, nothing to ship.
 * Text is React-escaped; the only elements created are our own <a>/<Link>.
 */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function RichText({
  text,
  className,
  taskLinks = true,
  highlight,
}: {
  text: string | null | undefined;
  className?: string;
  taskLinks?: boolean;
  /** Words to mark (chat @mentions): "me" ones stand out more. */
  highlight?: { token: string; me?: boolean }[];
}) {
  if (!text) return null;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  const marks = (highlight ?? []).filter((h) => h.token);
  const re = marks.length
    ? new RegExp(String.raw`(https?:\/\/[^\s<>"')\]]+)|(\bT-\d+\b)|((?:` + marks.map((h) => escapeRe(h.token)).sort((a, b) => b.length - a.length).join("|") + String.raw`)(?![\p{L}\p{N}]))`, "gu")
    : URL_RE;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) parts.push(<Fragment key={key++}>{text.slice(last, idx)}</Fragment>);
    const tok = m[0];
    if (m[1]) {
      // Trailing punctuation belongs to the sentence, not the link.
      const trimmed = tok.replace(/[.,;:!?]+$/, "");
      const tail = tok.slice(trimmed.length);
      parts.push(
        <a key={key++} href={trimmed} target="_blank" rel="noopener noreferrer nofollow" className="break-all font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-800">
          {trimmed}
        </a>
      );
      if (tail) parts.push(<Fragment key={key++}>{tail}</Fragment>);
    } else if (m[3]) {
      const me = marks.find((h) => h.token === tok)?.me;
      parts.push(
        <span key={key++} className={cn("rounded px-0.5 font-semibold", me ? "bg-amber-200/70 text-ink" : "bg-brand-100/80 text-ink")}>
          {tok}
        </span>
      );
    } else if (taskLinks) {
      parts.push(
        <Link key={key++} href={`/tasks/${tok.slice(2)}`} className="font-medium text-brand-700 hover:underline">
          {tok}
        </Link>
      );
    } else {
      parts.push(<Fragment key={key++}>{tok}</Fragment>);
    }
    last = idx + tok.length;
  }
  if (last < text.length) parts.push(<Fragment key={key++}>{text.slice(last)}</Fragment>);
  return <div className={cn("whitespace-pre-wrap break-words text-sm leading-relaxed text-ink", className)}>{parts}</div>;
}
