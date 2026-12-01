"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { OFFLINE_FAVICON } from "@/lib/offline-favicon";
import { useOnChange } from "@/lib/use-on-change";

/* ------------------------------ connectivity ------------------------------ */

function subscribeOnline(cb: () => void): () => void {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  document.addEventListener("visibilitychange", cb);
  window.addEventListener("pageshow", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
    document.removeEventListener("visibilitychange", cb);
    window.removeEventListener("pageshow", cb);
  };
}

/** Connection-status strip. Participates in LAYOUT (publishes --offline-h on
 * <html>); on reconnect flips green for a beat while caches revalidate. */
export function NetworkStrip() {
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
  const [reconnected, setReconnected] = useState(false);
  useOnChange(online, () => setReconnected(online));
  useEffect(() => {
    if (!reconnected) return;
    const t = window.setTimeout(() => setReconnected(false), 2500);
    return () => window.clearTimeout(t);
  }, [reconnected]);
  const state: "online" | "offline" | "reconnected" = !online ? "offline" : reconnected ? "reconnected" : "online";
  useEffect(() => {
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel*="icon"]');
    if (!links.length) return;
    if (state === "offline") {
      links.forEach((l) => {
        if (!l.dataset.onlineHref) l.dataset.onlineHref = l.href;
        l.href = OFFLINE_FAVICON;
      });
    } else {
      links.forEach((l) => {
        if (l.dataset.onlineHref) {
          l.href = l.dataset.onlineHref;
          delete l.dataset.onlineHref;
        }
      });
    }
  }, [state]);
  useEffect(() => {
    document.documentElement.style.setProperty("--offline-h", state === "online" ? "0px" : "36px");
    return () => {
      document.documentElement.style.setProperty("--offline-h", "0px");
    };
  }, [state]);
  if (state === "online") return null;
  const offline = state === "offline";
  return (
    <div
      role="status"
      className={cn("fixed inset-x-0 top-0 z-30 flex h-9 items-center px-4 text-xs font-semibold text-white lg:left-64", offline ? "bg-amber-500" : "bg-emerald-500")}
    >
      <StripMessage
        icon={
          offline ? (
            <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M1 1l22 22M16.72 11.06A10.94 10.94 0 0 1 19 12.55M5 12.55a10.94 10.94 0 0 1 5.17-2.39M10.71 5.05A16 16 0 0 1 22.58 9M1.42 9a15.91 15.91 0 0 1 4.7-2.88M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" />
            </svg>
          ) : (
            <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M20 6 9 17l-5-5" />
            </svg>
          )
        }
        text={offline ? "You’re offline — changes won’t save until you reconnect, and data may be out of date." : "Back online — refreshing your data."}
      />
    </div>
  );
}

function StripMessage({ icon, text }: { icon: React.ReactNode; text: string }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLSpanElement | null>(null);
  const [rolling, setRolling] = useState(false);
  useEffect(() => {
    const check = () => {
      const w = wrapRef.current;
      const m = measureRef.current;
      if (!w || !m) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      setRolling(!reduced && m.offsetWidth > w.clientWidth + 1);
    };
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [text]);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <span className="shrink-0">{icon}</span>
      <div ref={wrapRef} className="relative min-w-0 flex-1 overflow-hidden">
        {rolling ? (
          <div className="flex w-max animate-offline-marquee whitespace-nowrap">
            <span className="pr-16">{text}</span>
            <span className="pr-16" aria-hidden>
              {text}
            </span>
          </div>
        ) : (
          <span className="block truncate text-center">{text}</span>
        )}
        <span ref={measureRef} aria-hidden className="invisible absolute left-0 top-0 whitespace-nowrap">
          {text}
        </span>
      </div>
      <span className="w-[14px] shrink-0" aria-hidden />
    </div>
  );
}
