"use client";

import { memo, useId, useState } from "react";
import { cn } from "@/lib/cn";

type BannerSeries = { id: string; name: string; color: string; banner_at?: string | null } | null | undefined;

/**
 * (046) The wide 3 : 1 banner across the top of a meeting card.
 *
 * A series with an uploaded banner shows that image (cached for good: the URL carries its version).
 * Every other meeting gets the panel's own banner, drawn here in the same Graphite style as the
 * uploaded ones: dark base, a glow in the series colour (one-time meetings get a steady colour
 * picked from their name), a fading hairline grid, the meeting's initials on a glass tile, and its
 * date, name and series as live text. Sizes follow the banner's own width (container units), so it
 * looks the same on a phone and a wide screen, and it never shifts the card while loading.
 */
export const MeetingBanner = memo(function MeetingBanner({ title, heldAt, series, className }: { title: string; heldAt: string; series: BannerSeries; className?: string }) {
  const [broken, setBroken] = useState(false);
  const box = cn("relative block aspect-[3/1] w-full overflow-hidden bg-[#111214]", className);
  if (series?.banner_at && !broken) {
    return (
      <div className={box}>
        {/* eslint-disable-next-line @next/next/no-img-element -- served by the panel with its own caching */}
        <img
          src={`/api/meeting-series/${series.id}/banner?v=${encodeURIComponent(series.banner_at)}`}
          alt=""
          width={1200}
          height={400}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setBroken(true)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      </div>
    );
  }
  return <DefaultBanner title={title} heldAt={heldAt} series={series ?? null} className={box} />;
});

/** One-time meetings: a steady colour from the name, so the same meeting always looks the same. */
const ONE_TIME_GLOWS = ["#8b5cf6", "#14b8a6", "#0ea5e9", "#f43f5e", "#6366f1", "#10b981", "#f59e0b"];

function glowFor(series: BannerSeries, title: string): string {
  if (!series) {
    let h = 0;
    for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return ONE_TIME_GLOWS[h % ONE_TIME_GLOWS.length];
  }
  const c = /^#[0-9a-f]{6}$/i.test(series.color) ? series.color : "#64748b";
  const n = parseInt(c.slice(1), 16);
  const lum = 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
  return lum < 60 ? "#a8a29e" : c; // too dark to glow on the dark base: silver
}

/** "Mobile Apps Weekly Meeting · 3 Dec 2026" → "Mobile Apps Weekly Meeting" (the date is shown on its own line). */
function bannerName(title: string): string {
  return title.replace(/\s+[·•|-]\s+\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4}\s*$/, "").trim() || title;
}

function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w && !/^(x|and|of|the|for|meeting|weekly)$/i.test(w));
  const pick = words.length ? words : name.split(/\s+/).filter(Boolean);
  return ((pick[0]?.[0] ?? "M") + (pick[1]?.[0] ?? "")).toUpperCase();
}

const dayFmt = new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: "Asia/Kolkata" });

function DefaultBanner({ title, heldAt, series, className }: { title: string; heldAt: string; series: BannerSeries; className: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const name = bannerName(title);
  const glow = glowFor(series, title);
  const caption = !series ? "One-time meeting" : series.name.trim().toLowerCase() === name.toLowerCase() ? "Meeting series" : series.name;
  let date = "";
  try {
    date = dayFmt.format(new Date(heldAt));
  } catch {
    /* no date line */
  }
  // Shorter names set larger, as a designer would; long ones take two lines at a smaller size.
  const size = name.length <= 16 ? "text-[5.5cqw]" : name.length <= 24 ? "text-[4.65cqw]" : "text-[3.85cqw]";
  const id = (k: string) => `${k}-${uid}`;
  return (
    <div className={cn(className, "@container select-none text-white")} aria-hidden>
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 1200 400" preserveAspectRatio="xMidYMid slice" focusable="false">
        <defs>
          <linearGradient id={id("b")} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#0d0e10" />
            <stop offset="1" stopColor="#18191c" />
          </linearGradient>
          <radialGradient id={id("g")} cx="0.82" cy="0.18" r="0.62">
            <stop offset="0" stopColor={glow} stopOpacity="0.55" />
            <stop offset="0.45" stopColor={glow} stopOpacity="0.16" />
            <stop offset="1" stopColor={glow} stopOpacity="0" />
          </radialGradient>
          <radialGradient id={id("h")} cx="0.55" cy="1.05" r="0.5">
            <stop offset="0" stopColor={glow} stopOpacity="0.22" />
            <stop offset="1" stopColor={glow} stopOpacity="0" />
          </radialGradient>
          <pattern id={id("p")} width="40" height="40" patternUnits="userSpaceOnUse">
            <path d="M40 0H0V40" fill="none" stroke="#fff" strokeOpacity="0.055" />
          </pattern>
          <radialGradient id={id("f")} cx="0.8" cy="0.4" r="0.7">
            <stop offset="0" stopColor="#fff" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
          <mask id={id("m")}>
            <rect width="1200" height="400" fill={`url(#${id("f")})`} />
          </mask>
          <linearGradient id={id("t")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fff" stopOpacity="0.14" />
            <stop offset="1" stopColor="#fff" stopOpacity="0.04" />
          </linearGradient>
          <linearGradient id={id("e")} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fff" stopOpacity="0.35" />
            <stop offset="1" stopColor="#fff" stopOpacity="0.06" />
          </linearGradient>
        </defs>
        <rect width="1200" height="400" fill={`url(#${id("b")})`} />
        <rect width="1200" height="400" fill={`url(#${id("g")})`} />
        <rect width="1200" height="400" fill={`url(#${id("h")})`} />
        <rect width="1200" height="400" fill={`url(#${id("p")})`} mask={`url(#${id("m")})`} />
        <g transform="translate(860 80)">
          <rect width="240" height="240" rx="56" fill={`url(#${id("t")})`} stroke={`url(#${id("e")})`} strokeWidth="2" />
          <text x="120" y="153" textAnchor="middle" fontSize="96" fontWeight="600" fill="#fff" letterSpacing="-2" style={{ fontFamily: "var(--font-sans)" }}>
            {initials(name)}
          </text>
        </g>
      </svg>
      <div className="absolute inset-y-0 left-[6.67cqw] right-[31cqw] flex flex-col justify-center">
        {date && <p className="truncate text-[1.85cqw] font-medium leading-tight text-white/60">{date}</p>}
        <p className={cn("mt-[1cqw] line-clamp-2 break-words font-bold leading-[1.08] tracking-[-0.022em] text-white", size)}>{name}</p>
        <p className="mt-[1.4cqw] truncate text-[2cqw] leading-tight text-white/50">{caption}</p>
      </div>
    </div>
  );
}
