"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { holdCvRender } from "@/lib/cv-restore";
import { tabMemGet, tabMemSet } from "@/lib/compat";

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const bodyScrollLocked = () => document.body.style.overflow === "hidden";
const readScrollMap = (): Record<string, number> => {
  try {
    return JSON.parse(tabMemGet("ft:scroll") || "{}") || {};
  } catch {
    return {};
  }
};

/**
 * Owns the window scroll across route changes — replacing BOTH Next's
 * unreliable scroll-to-top and the browser's native Back/Forward restoration
 * (which re-applies the target offset while the OUTGOING screen is still
 * mounted, flashing it). Forward navigations start at the top; Back/Forward and
 * reloads land exactly where the user left — applied after commit, re-applied
 * while async data below the fold is still growing the page.
 */
export function ScrollManager() {
  const pathname = usePathname();
  const pathRef = useRef(pathname);
  const fromHistoryRef = useRef(false);
  const firstRef = useRef(true);
  const restoringRef = useRef(false);

  useEffect(() => {
    window.history.scrollRestoration = "manual";
    let raf = 0;
    let flushTimer = 0;
    let pendingY: number | null = null;
    // The position is noted per frame in memory and written to storage on a trailing
    // timer (and on hide): one synchronous storage write per scroll, not per frame.
    const flush = () => {
      flushTimer = 0;
      if (pendingY === null) return;
      const map = readScrollMap();
      // Re-inserted so the most recent pages sit last; only the last 100 are kept, so the map
      // (parsed and written on every flush) stays small in a long-lived tab.
      delete map[pathRef.current];
      map[pathRef.current] = pendingY;
      const keys = Object.keys(map);
      for (let i = 0; i < keys.length - 100; i++) delete map[keys[i]];
      pendingY = null;
      tabMemSet("ft:scroll", JSON.stringify(map));
    };
    const save = () => {
      if (restoringRef.current || bodyScrollLocked()) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (restoringRef.current || bodyScrollLocked()) return;
        pendingY = window.scrollY;
        if (!flushTimer) flushTimer = window.setTimeout(flush, 250);
      });
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flush);
    const onPop = () => {
      if (window.location.pathname !== pathRef.current) fromHistoryRef.current = true;
    };
    window.addEventListener("scroll", save, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("scroll", save);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flush);
      window.clearTimeout(flushTimer);
      flush();
      window.removeEventListener("popstate", onPop);
      cancelAnimationFrame(raf);
    };
  }, []);

  useIsoLayoutEffect(() => {
    pathRef.current = pathname;
    window.history.scrollRestoration = "manual";
    const restore = fromHistoryRef.current || firstRef.current;
    fromHistoryRef.current = false;
    firstRef.current = false;
    let target = 0;
    if (restore) target = Number(readScrollMap()[pathname]) || 0;
    if (target <= 8) {
      window.scrollTo(0, target);
      return;
    }
    restoringRef.current = true;
    const releaseCv = holdCvRender();
    let done = false;
    let iv = 0;
    const finish = () => {
      if (done) return;
      done = true;
      restoringRef.current = false;
      releaseCv();
      window.clearInterval(iv);
      window.removeEventListener("wheel", cancel);
      window.removeEventListener("touchstart", cancel);
      window.removeEventListener("pointerdown", cancel);
      window.removeEventListener("keydown", cancel);
    };
    const cancel = () => {
      if (!bodyScrollLocked()) finish();
    };
    const started = Date.now();
    let deadline = started + 6000;
    let lastHeight = -1;
    const apply = () => {
      if (bodyScrollLocked()) {
        if (Date.now() - started > 60_000) {
          finish();
          return;
        }
        deadline = Date.now() + 6000;
        return;
      }
      const h = document.documentElement.scrollHeight;
      if (h !== lastHeight) {
        lastHeight = h;
        deadline = Date.now() + 6000;
      }
      const max = Math.max(0, h - window.innerHeight);
      window.scrollTo(0, Math.min(target, max));
      if (max >= target) {
        finish();
        return;
      }
      if (Date.now() > deadline || Date.now() - started > 60_000) finish();
    };
    apply();
    if (!done) {
      iv = window.setInterval(apply, 120);
      window.addEventListener("wheel", cancel, { passive: true });
      window.addEventListener("touchstart", cancel, { passive: true });
      window.addEventListener("pointerdown", cancel);
      window.addEventListener("keydown", cancel);
    }
    return finish;
  }, [pathname]);
  return null;
}
