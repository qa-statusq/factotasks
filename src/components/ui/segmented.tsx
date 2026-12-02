"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

interface SegmentOption<T extends string> {
  value: T;
  label: React.ReactNode;
  title?: string;
}

/**
 * Segmented control: a quiet track, the selected segment lifted as a white
 * tab with a hairline shadow — nothing floats with dead space around it.
 * Keyboard: arrow keys move the selection (native radio semantics via
 * role="radiogroup").
 *
 * The lifted tab is ONE element that glides to the chosen segment (transform +
 * width only, so it never triggers layout or repaints the labels). Until it has
 * been measured (server render, first paint) the selected button paints the tab
 * itself, so there is never a frame without a visible selection; the slide only
 * runs for changes after mount, never on first appearance.
 */
export function Segmented<T extends string>({ value, onChange, options, size = "md", className, "aria-label": ariaLabel }: { value: T; onChange: (v: T) => void; options: SegmentOption<T>[]; size?: "sm" | "md"; className?: string; "aria-label"?: string }) {
  const idx = options.findIndex((o) => o.value === value);
  const track = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  const [glide, setGlide] = useState(false);

  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const measure = () => {
      const btn = el.children[idx + 1] as HTMLElement | undefined; // child 0 is the thumb
      // Not laid out (inside a hidden panel): let the button paint its own tab until it is.
      if (!btn || btn.offsetWidth === 0) return setThumb(null);
      setThumb((cur) => (cur && cur.x === btn.offsetLeft && cur.w === btn.offsetWidth ? cur : { x: btn.offsetLeft, w: btn.offsetWidth }));
    };
    measure();
    // Labels can change width (counts, font load, viewport): re-measure without animating jumps.
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [idx, options.length]);

  useLayoutEffect(() => {
    if (!thumb || glide) return;
    const raf = requestAnimationFrame(() => setGlide(true));
    return () => cancelAnimationFrame(raf);
  }, [thumb, glide]);

  const lifted = "bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0_0_1px_rgba(0,0,0,0.04)]";
  return (
    <div
      ref={track}
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn("relative inline-flex shrink-0 items-stretch rounded-lg bg-brand-100/80 p-[3px]", className)}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = options[(idx + (e.key === "ArrowRight" ? 1 : -1) + options.length) % options.length];
        if (next) onChange(next.value);
      }}
    >
      <span
        aria-hidden
        className={cn("pointer-events-none absolute bottom-[3px] left-0 top-[3px] rounded-[6px]", lifted, glide && "transition-[transform,width] duration-200 ease-[cubic-bezier(0.2,0.8,0.2,1)]", !thumb && "hidden")}
        style={thumb ? { width: thumb.w, transform: `translateX(${thumb.x}px)` } : undefined}
      />
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.title}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={cn(
              "relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] font-medium transition-colors duration-150",
              size === "sm" ? "h-7 px-2.5 text-[12.5px]" : "h-8 px-3 text-[13px]",
              on ? cn("text-ink", !thumb && lifted) : "text-ink-muted hover:text-ink"
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
