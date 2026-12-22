"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { anchorRect } from "@/lib/viewport";
import { FOLD_DELAY_MS, FOLD_MS, reducedMotion } from "@/lib/use-leaving";

/** The panel's one easing: quick to start, soft to land, no bounce. */
const EASE = "cubic-bezier(.22, 1, .36, 1)";

/** A list row that folds shut when `leaving`, and opens when it mounts with `entering`. */
export function FoldLi({ leaving = false, entering = false, ...props }: React.LiHTMLAttributes<HTMLLIElement> & { leaving?: boolean; entering?: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  const enters = useRef(entering);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el?.animate || reducedMotion()) return;
    const opening = !leaving && enters.current;
    if (leaving) enters.current = false;
    if (!leaving && !opening) return;
    const cs = getComputedStyle(el);
    const open = { height: cs.height, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, borderTopWidth: cs.borderTopWidth, borderBottomWidth: cs.borderBottomWidth, opacity: 1 };
    const shut = { height: "0px", paddingTop: "0px", paddingBottom: "0px", borderTopWidth: "0px", borderBottomWidth: "0px", opacity: 0 };
    el.style.overflow = "hidden";
    if (leaving) el.style.pointerEvents = "none";
    const restore = () => {
      el.style.overflow = "";
      el.style.pointerEvents = "";
    };
    const a = leaving ? el.animate([open, shut], { duration: FOLD_MS, delay: FOLD_DELAY_MS, easing: EASE, fill: "forwards" }) : el.animate([shut, open], { duration: 420, easing: EASE });
    if (opening) a.onfinish = restore;
    return () => {
      a.cancel();
      restore();
    };
  }, [leaving]);
  return <li ref={ref} {...props} />;
}

/** A number that rolls to its new value when it changes while on screen (never on first paint). */
export function Roll({ value, delta = false, className }: { value: number; delta?: boolean; className?: string }) {
  const [s, setS] = useState<{ now: number; was: number | null; diff: number; n: number }>({ now: value, was: null, diff: 0, n: 0 });
  if (s.now !== value) setS({ now: value, was: s.now, diff: value - s.now, n: s.n + 1 });
  return (
    <span className={cn("roll tabular-nums", s.diff < 0 && "roll-down", className)}>
      <span className="roll-box">
        {s.was !== null && (
          <span key={`was${s.n}`} className="roll-was" aria-hidden onAnimationEnd={() => setS((x) => ({ ...x, was: null }))}>
            {s.was}
          </span>
        )}
        <span key={s.n} className={cn(s.n > 0 && "roll-now")}>
          {value}
        </span>
      </span>
      {delta && s.n > 0 && s.diff !== 0 && (
        <span key={`d${s.n}`} className="roll-delta" aria-hidden>
          {s.diff > 0 ? `+${s.diff}` : `−${-s.diff}`}
        </span>
      )}
    </span>
  );
}

/** A tick; with `draw` it writes itself in once. */
export function Tick({ size = 12, draw = false, className }: { size?: number; draw?: boolean; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn("shrink-0", draw && "tick-draw", className)}>
      <path d="M5 13l4.5 4.5L19 7" />
    </svg>
  );
}

/**
 * One highlight that glides to the active item. Put it first inside a `glide-track` box and mark the
 * active item with `data-glide-on`. Until it is measured (server render, first paint) the item shows
 * its own highlight; globals.css hides that one once this is ready.
 */
export function Glide({ on, line = false, className, children }: { /** Changes with the active item. */ on: string; /** An underline instead of a box. */ line?: boolean; className?: string; children?: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [slide, setSlide] = useState(false);
  useLayoutEffect(() => {
    const track = ref.current?.parentElement;
    if (!track) return;
    const measure = () => {
      const el = track.querySelector("[data-glide-on]");
      const a = el && anchorRect(el);
      if (!a || a.width === 0) return setBox(null);
      const t = anchorRect(track);
      const next = { x: a.left - t.left + track.scrollLeft, y: a.top - t.top + track.scrollTop, w: a.width, h: a.height };
      // An underline stays inside the bar, which clips what hangs over its edge.
      if (line) next.h = Math.min(next.h, track.clientHeight - next.y);
      setBox((c) => (c && Math.abs(c.x - next.x) + Math.abs(c.y - next.y) + Math.abs(c.w - next.w) + Math.abs(c.h - next.h) < 0.5 ? c : next));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(track);
    return () => ro?.disconnect();
  }, [on, line]);
  useLayoutEffect(() => {
    if (!box) return;
    const raf = requestAnimationFrame(() => setSlide(true));
    return () => cancelAnimationFrame(raf);
  }, [box]);
  return (
    <span
      ref={ref}
      aria-hidden
      className={cn("pointer-events-none absolute left-0 top-0", box ? "glide-ready" : "hidden", slide && "glide-slide", className)}
      style={box ? (line ? { width: box.w, transform: `translate(${box.x}px, ${box.y + box.h - 2}px)` } : { width: box.w, height: box.h, transform: `translate(${box.x}px, ${box.y}px)` }) : undefined}
    >
      {children}
    </span>
  );
}
