"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * Expands and folds a section smoothly (the 0fr → 1fr grid-row technique: no
 * height measuring, works in every current browser). Closed content is
 * unmounted after the fold, so a collapsed section costs nothing; while folding
 * it is `inert`, so focus and clicks never land in it.
 *
 * Starts open without animating when `open` is true on first render.
 */
export function Collapse({ open, children, className }: { open: boolean; children: React.ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open);
  // Whether the open state has been painted once collapsed (so the grow can transition from it).
  const [primed, setPrimed] = useState(open);
  if (open && !mounted) setMounted(true); // render-time adjustment, no extra effect pass

  // Opening: paint collapsed, then expand on the next frame.
  useEffect(() => {
    if (!open || primed) return;
    let r2 = 0;
    const r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => setPrimed(true));
    });
    return () => {
      cancelAnimationFrame(r1);
      cancelAnimationFrame(r2);
    };
  }, [open, primed]);

  // Closing: unmount once the fold has played (a timer, since transitionend never fires when hidden).
  useEffect(() => {
    if (open || !mounted) return;
    const t = setTimeout(() => {
      setMounted(false);
      setPrimed(false);
    }, 240);
    return () => clearTimeout(t);
  }, [open, mounted]);

  if (!mounted) return null;
  const expanded = open && primed;
  return (
    <div className={cn("grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)]", expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")} inert={!open}>
      <div className="min-h-0 overflow-hidden">
        <div className={className}>{children}</div>
      </div>
    </div>
  );
}
