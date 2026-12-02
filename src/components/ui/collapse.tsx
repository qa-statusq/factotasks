"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";

/**
 * Shows and hides a section the way fast products do: it takes its space at once
 * and its content fades in with a 4px drop (opacity + transform only, so the GPU
 * composites it and nothing below re-lays out frame by frame — animating height
 * made long pages stutter). Closing fades it out for 120ms, then unmounts it, so
 * a closed section costs nothing; while fading out it is `inert`.
 *
 * Starts open without animating when `open` is true on first render.
 */
export function Collapse({ open, children, className }: { open: boolean; children: React.ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open);
  const [animate, setAnimate] = useState(false); // false on first render: an initially open section just shows
  if (open && !mounted) {
    setMounted(true); // render-time adjustment, no extra effect pass
    setAnimate(true);
  }

  useEffect(() => {
    if (open || !mounted) return;
    const t = setTimeout(() => setMounted(false), 120);
    return () => clearTimeout(t);
  }, [open, mounted]);

  if (!mounted) return null;
  return (
    <div className={cn(className, open ? animate && "animate-reveal" : "animate-conceal")} inert={!open}>
      {children}
    </div>
  );
}
