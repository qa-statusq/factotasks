import Link from "next/link";
import { Fragment } from "react";
import { IconExternal } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { linkName, splitText } from "@/lib/linkify";

interface LinkedProps {
  text: string | null | undefined;
  /** T-123 opens its task (off in the deck and the printed minutes). */
  taskLinks?: boolean;
  /** Long addresses as a short name ("Google Doc"), the full one on hover. */
  shortLinks?: boolean;
  /** Words to mark (chat @mentions): "me" ones stand out more. */
  highlight?: { token: string; me?: boolean }[];
}

/**
 * Text with its web links clickable (new tab, no referrer) and T-123 references linked to their
 * task, in whatever style it sits in. Use it for anything people typed. Not inside a link or button.
 * No markdown engine: text is React-escaped; the only elements created are our own <a>/<Link>.
 */
export function LinkedText({ text, taskLinks = true, shortLinks = false, highlight }: LinkedProps) {
  if (!text) return null;
  return splitText(text, highlight?.map((h) => h.token)).map((p, i) => {
    if (p.kind === "url")
      return (
        <a
          key={i}
          href={p.href}
          title={shortLinks ? p.href : undefined}
          target="_blank"
          rel="noopener noreferrer nofollow"
          onClick={(e) => e.stopPropagation()}
          className={cn("font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-800", shortLinks ? "break-words" : "break-all")}
        >
          {shortLinks ? linkName(p.href) : p.text}
          {shortLinks && <IconExternal size={11} className="ml-1 inline-block align-[-1px] opacity-70" />}
        </a>
      );
    if (p.kind === "mark")
      return (
        <span key={i} className={cn("rounded px-0.5 font-semibold", highlight?.find((h) => h.token === p.text)?.me ? "bg-amber-200/70 text-ink" : "bg-brand-100/80 text-ink")}>
          {p.text}
        </span>
      );
    if (p.kind === "task" && taskLinks)
      return (
        <Link key={i} href={`/tasks/${p.text.slice(2)}`} className="font-medium text-brand-700 hover:underline">
          {p.text}
        </Link>
      );
    return <Fragment key={i}>{p.text}</Fragment>;
  });
}

/** The same as a block of its own: paragraphs preserved, long strings wrapped. */
export function RichText({ className, ...rest }: LinkedProps & { className?: string }) {
  if (!rest.text) return null;
  return (
    <div className={cn("whitespace-pre-wrap break-words text-sm leading-relaxed text-ink", className)}>
      <LinkedText {...rest} />
    </div>
  );
}
