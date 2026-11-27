"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * A side column that stays pinned beside the main content on wide screens — but ONLY while it fits
 * on the screen. A pinned column taller than the window used to hide its lower boxes (Recordings,
 * People…) below the bottom edge, unreachable until the very end of a long page; and an inner
 * scrollbar is easy to miss. So it pins when it fits, and otherwise simply scrolls with the page.
 *
 * `from`: the breakpoint where it sits beside the content ("lg" | "xl"); below it the column is just
 * stacked and never pinned. One ResizeObserver, no scroll listeners.
 */
const MIN_WIDTH = { lg: 1024, xl: 1280 } as const;
const TOP_GAP = 24; // matches top-6
const BOTTOM_GAP = 24;

export function StickyAside({ from = "lg", className, children }: { from?: "lg" | "xl"; className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [pin, setPin] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const mq = window.matchMedia(`(min-width: ${MIN_WIDTH[from]}px)`);
    const check = () => setPin(mq.matches && el.offsetHeight + TOP_GAP + BOTTOM_GAP <= window.innerHeight);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    window.addEventListener("resize", check);
    mq.addEventListener("change", check);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", check);
      mq.removeEventListener("change", check);
    };
  }, [from]);
  return (
    <aside ref={ref} className={cn("flex min-w-0 flex-col gap-4", from === "xl" ? "xl:self-start" : "lg:self-start", pin && "sticky top-6", className)}>
      {children}
    </aside>
  );
}
