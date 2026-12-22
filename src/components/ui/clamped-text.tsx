"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { LinkedText } from "@/components/ui/rich-text";
import { cn } from "@/lib/cn";

const CLAMP: Record<number, string> = { 1: "line-clamp-1", 2: "line-clamp-2", 3: "line-clamp-3", 4: "line-clamp-4", 5: "line-clamp-5", 6: "line-clamp-6" };

/**
 * Text folded to `lines` lines with a More/Less toggle that appears ONLY when
 * the text really overflows — measured in the browser, not guessed from the
 * character count (a 230-character line and a 5-line note are both "long"
 * by count, but only one needs a button). Links in it are clickable.
 */
export function ClampedText({ text, lines = 2, taskLinks, className, buttonClassName, moreLabel = "More", lessLabel = "Less" }: { text: string | null | undefined; lines?: number; taskLinks?: boolean; className?: string; buttonClassName?: string; moreLabel?: string; lessLabel?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const body = text?.trim() ?? "";

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    // Measured before the first paint (and again on any resize) so the button
    // is in the first frame and never pushes the content below it down a line later.
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [body, lines, open]);

  if (!body) return null;
  return (
    <div className={className}>
      <div ref={ref} className={cn("whitespace-pre-wrap break-words", !open && (CLAMP[lines] ?? "line-clamp-2"))}>
        <LinkedText text={body} taskLinks={taskLinks} />
      </div>
      {(overflows || open) && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setOpen((o) => !o);
          }}
          className={cn("font-medium text-brand-700 hover:text-brand-800", /(^|\s)text-/.test(buttonClassName ?? "") ? "" : "mt-0.5 text-[11.5px]", buttonClassName)}
        >
          {open ? lessLabel : moreLabel}
        </button>
      )}
    </div>
  );
}
