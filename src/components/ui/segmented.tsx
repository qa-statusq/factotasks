"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

interface SegmentOption<T extends string> {
  value: T;
  label: React.ReactNode;
  title?: string;
}

/**
 * Segmented control: a quiet track with ONE white thumb that glides to the chosen segment
 * (measured from the buttons, so segments of any width work). Keyboard: arrow keys move the
 * selection (native radio semantics via role="radiogroup").
 */
export function Segmented<T extends string>({ value, onChange, options, size = "md", className, "aria-label": ariaLabel }: { value: T; onChange: (v: T) => void; options: SegmentOption<T>[]; size?: "sm" | "md"; className?: string; "aria-label"?: string }) {
  const idx = options.findIndex((o) => o.value === value);
  const track = useRef<HTMLDivElement | null>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  // The first placement doesn't animate (no slide in from nowhere); later moves glide.
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const place = () => {
      const btn = el.querySelectorAll<HTMLButtonElement>("[role=radio]")[idx];
      setThumb(btn ? { x: btn.offsetLeft, w: btn.offsetWidth } : null);
    };
    place();
    // The track AND every segment: a label that changes width (a count going 9 → 10) moves the thumb too.
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    ro?.observe(el);
    el.querySelectorAll<HTMLButtonElement>("[role=radio]").forEach((b) => ro?.observe(b));
    const t = window.requestAnimationFrame(() => setReady(true));
    return () => {
      ro?.disconnect();
      window.cancelAnimationFrame(t);
    };
  }, [idx, options.length]);

  return (
    <div
      ref={track}
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn("relative inline-flex shrink-0 items-stretch rounded-lg bg-ink/[0.055] p-[3px]", className)}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = options[(idx + (e.key === "ArrowRight" ? 1 : -1) + options.length) % options.length];
        if (next) onChange(next.value);
      }}
    >
      {thumb && (
        <span
          aria-hidden
          className={cn("absolute bottom-[3px] top-[3px] left-0 rounded-[7px] bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0_0_1px_rgba(0,0,0,0.04)]", ready && "transition-[transform,width] duration-300 ease-smooth")}
          style={{ width: thumb.w, transform: `translateX(${thumb.x}px)` }}
        />
      )}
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
              "relative z-[1] inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] font-medium transition-colors duration-200",
              size === "sm" ? "h-7 px-2.5 text-[12.5px]" : "h-8 px-3 text-[13px]",
              on ? "text-ink" : "text-ink-muted hover:text-ink",
              // Before the thumb is measured (first paint), the chosen segment carries its own fill.
              on && !thumb && "bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.08),0_0_0_1px_rgba(0,0,0,0.04)]"
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
