"use client";

import { useCallback, useEffect } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

/**
 * Where to go after leaving a page that can't stay open (its item was deleted, or no longer exists):
 * back to the screen the person came from — the meeting a task was opened from, the app page, the
 * filtered list — not a fixed list. The tab's in-app visits are kept in sessionStorage (per tab,
 * survives a reload); a link opened from outside has none, so it falls back to the list.
 */
const KEY = "ft:nav";
const MAX = 40;

function read(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.startsWith("/")) : [];
  } catch {
    return [];
  }
}

function write(list: string[]) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(list.slice(-MAX)));
  } catch {
    /* storage off: the fallback list is used */
  }
}

const pathOf = (url: string) => url.split(/[?#]/)[0];

/** Record a visit. The same page again (a filter or tab change) updates its entry instead of piling up. */
export function recordVisit(url: string) {
  const list = read();
  if (list.length && pathOf(list[list.length - 1]) === pathOf(url)) list[list.length - 1] = url;
  else list.push(url);
  write(list);
}

/** The latest visited page that is not under any of `leaving` (path prefixes, e.g. "/tasks/<id>"). */
export function backTarget(leaving: string[], fallback: string): string {
  const under = (url: string) => leaving.some((p) => pathOf(url) === p || pathOf(url).startsWith(`${p}/`));
  const list = read();
  for (let i = list.length - 1; i >= 0; i--) if (!under(list[i])) return list[i];
  return fallback;
}

/** Mounted once in the app shell: records every in-app page (with its filters) as the person moves. */
export function NavTracker() {
  const pathname = usePathname();
  const search = useSearchParams();
  const qs = search?.toString() ?? "";
  useEffect(() => {
    if (pathname) recordVisit(qs ? `${pathname}?${qs}` : pathname);
  }, [pathname, qs]);
  return null;
}

/**
 * `leave(["/tasks/<id>"], "/tasks")` — replace the current page with the one the person came from
 * (or the fallback). Replace, not push: Back never returns to the page that is gone.
 */
export function useLeave() {
  const router = useRouter();
  return useCallback((leaving: string[], fallback: string) => router.replace(backTarget(leaving, fallback)), [router]);
}
