"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";

/**
 * Jugnu (जुगनू, "firefly") — the panel's assistant. A round glowing badge with a small face:
 * it blinks now and then, its eyes follow the pointer, it looks around while thinking and smiles
 * when an answer lands; hovered, its wings open and it grins; the firefly light on its tail pulses. All motion stops under reduced motion.
 */
export const JUGNU = "Jugnu";

export type JugnuMood = "idle" | "thinking" | "happy";

export function JugnuAvatar({ size = 28, mood = "idle", follow = true, className }: { size?: number; mood?: JugnuMood; follow?: boolean; className?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  // Eyes follow the pointer (no re-render: two CSS variables on the element).
  useEffect(() => {
    if (!follow || mood === "thinking") return;
    const el = ref.current;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const on = (e: PointerEvent) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const b = el.getBoundingClientRect();
        const dx = e.clientX - (b.left + b.width / 2);
        const dy = e.clientY - (b.top + b.height / 2);
        const d = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, d / 160);
        el.style.setProperty("--jx", `${((dx / d) * 1.6 * k).toFixed(2)}px`);
        el.style.setProperty("--jy", `${((dy / d) * 1.3 * k).toFixed(2)}px`);
      });
    };
    window.addEventListener("pointermove", on, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", on);
      el.style.removeProperty("--jx");
      el.style.removeProperty("--jy");
    };
  }, [follow, mood]);

  const id = `jg${size}`;
  return (
    <svg ref={ref} width={size} height={size} viewBox="0 0 32 32" aria-hidden className={cn("jugnu shrink-0 overflow-visible", `jugnu-${mood}`, className)}>
      <defs>
        <linearGradient id={`${id}-b`} x1="4" y1="3" x2="28" y2="29" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4285f4" />
          <stop offset=".55" stopColor="#9b72cb" />
          <stop offset="1" stopColor="#d96570" />
        </linearGradient>
        <radialGradient id={`${id}-g`} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(26.5 26) scale(6)">
          <stop stopColor="#ffd75e" />
          <stop offset="1" stopColor="#ffd75e" stopOpacity="0" />
        </radialGradient>
      </defs>
      {/* wings: folded away until he is hovered (.jugnu-open / .jugnu-wave in globals.css) */}
      <g className="jugnu-wing jugnu-wing-l">
        <ellipse cx="2.5" cy="7" rx="7" ry="3.6" transform="rotate(28 2.5 7)" fill="#a9c3fb" fillOpacity=".7" stroke="#7fa2ee" strokeWidth=".5" />
      </g>
      <g className="jugnu-wing jugnu-wing-r">
        <ellipse cx="29.5" cy="7" rx="7" ry="3.6" transform="rotate(-28 29.5 7)" fill="#cdb8ee" fillOpacity=".75" stroke="#a88bd6" strokeWidth=".5" />
      </g>
      {/* firefly glow on the tail */}
      <circle className="jugnu-glow" cx="26.5" cy="26" r="6" fill={`url(#${id}-g)`} />
      <circle cx="16" cy="15.5" r="13" fill={`url(#${id}-b)`} />
      {/* soft shine */}
      <ellipse cx="11.5" cy="9" rx="5" ry="2.6" fill="#fff" opacity=".18" transform="rotate(-25 11.5 9)" />
      {/* antennae */}
      <path className="jugnu-antennae" d="M12.5 3.6c-.6-1.4-1.6-2.2-2.8-2.4M19.5 3.6c.6-1.4 1.6-2.2 2.8-2.4" stroke="#9b72cb" strokeWidth="1.3" strokeLinecap="round" fill="none" />
      <g className="jugnu-eyes">
        <g className="jugnu-blink">
          <ellipse cx="11.8" cy="14.5" rx="2.2" ry="2.7" fill="#fff" />
          <ellipse cx="20.2" cy="14.5" rx="2.2" ry="2.7" fill="#fff" />
          <g className="jugnu-pupils">
            <circle cx="12" cy="14.9" r="1.15" fill="#1c1c1a" />
            <circle cx="20.4" cy="14.9" r="1.15" fill="#1c1c1a" />
          </g>
        </g>
      </g>
      {/* mouth: a small smile, a big one when happy, an "o" while thinking */}
      {mood === "thinking" ? (
        <circle cx="16" cy="20.6" r="1.2" fill="#fff" opacity=".9" />
      ) : (
        <>
          <path className="jugnu-smile" d={mood === "happy" ? "M12.6 19.4c1.9 2.6 4.9 2.6 6.8 0" : "M13.6 19.9c1.4 1.3 3.4 1.3 4.8 0"} stroke="#fff" strokeWidth="1.5" strokeLinecap="round" fill="none" />
          <path className="jugnu-grin" d="M12.4 19.2c1.9 3 5.3 3 7.2 0z" fill="#fff" />
        </>
      )}
      {/* firefly light */}
      <circle className="jugnu-light" cx="26.5" cy="26" r="2.3" fill="#ffd75e" stroke="#fff" strokeWidth=".8" />
    </svg>
  );
}

/** Jugnu asleep: nothing left to do here (empty approval queue). */
export function JugnuNap({ size = 64 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="overflow-visible">
      <defs>
        <linearGradient id="jg-nap" x1="4" y1="3" x2="28" y2="29" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4285f4" />
          <stop offset=".55" stopColor="#9b72cb" />
          <stop offset="1" stopColor="#d96570" />
        </linearGradient>
      </defs>
      <path d="M12.5 3.6c-.6-1.4-1.6-2.2-2.8-2.4M19.5 3.6c.6-1.4 1.6-2.2 2.8-2.4" stroke="#9b72cb" strokeWidth="1.3" strokeLinecap="round" fill="none" />
      <circle cx="16" cy="15.5" r="13" fill="url(#jg-nap)" />
      <path d="M9.6 14.6c1.2 1.5 3.2 1.5 4.4 0M18 14.6c1.2 1.5 3.2 1.5 4.4 0M14 20c1.2 1.1 2.8 1.1 4 0" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" fill="none" />
      <circle className="jugnu-light" cx="26.5" cy="26" r="2.3" fill="#ffd75e" stroke="#fff" strokeWidth=".8" />
      <text className="jugnu-nap-z" x="28" y="7" fontSize="7" fontWeight="700" fill="#9b72cb">
        z
      </text>
    </svg>
  );
}
