"use client";

import Link from "next/link";
import { cn } from "@/lib/cn";
import { Glide } from "@/components/ui/motion";

/**
 * The sidebar keeps one item per area; the pages inside an area are tabs above the page:
 *  Meetings (Meetings · Recordings · Decisions), Team (People · Standup · Workload · Analytics),
 *  Settings (Settings · Activity). Shown only on those list pages, never on a single meeting or task.
 */
type Group = "meetings" | "team" | "settings";
type Tab = { href: string; label: string; show: (v: Viewer) => boolean };
type Viewer = { admin: boolean; meetings: boolean; meetingsOnly: boolean };

const GROUPS: Record<Group, Tab[]> = {
  meetings: [
    { href: "/meetings", label: "Meetings", show: (v) => v.meetings },
    { href: "/recordings", label: "Recordings", show: (v) => v.meetings },
    { href: "/decisions", label: "Decisions", show: (v) => v.meetings },
  ],
  team: [
    { href: "/team", label: "People", show: (v) => !v.meetingsOnly },
    { href: "/standup", label: "Standup", show: (v) => !v.meetingsOnly },
    { href: "/team/workload", label: "Workload", show: (v) => v.admin },
    { href: "/analytics", label: "Analytics", show: (v) => !v.meetingsOnly },
  ],
  settings: [
    { href: "/settings", label: "Settings", show: (v) => v.admin },
    { href: "/activity", label: "Activity", show: (v) => v.admin },
  ],
};

/** Which area a path belongs to (for the sidebar's active item). Meeting pages count, tabs or not. */
export function inGroup(pathname: string, g: Group): boolean {
  if (g === "meetings") return pathname === "/meetings" || pathname.startsWith("/meetings/") || pathname === "/recordings" || pathname === "/decisions";
  return GROUPS[g].some((t) => pathname === t.href);
}

export function SectionTabs({ pathname, ...v }: { pathname: string } & Viewer) {
  const group = (Object.keys(GROUPS) as Group[]).find((g) => GROUPS[g].some((t) => t.href === pathname));
  if (!group) return null;
  const tabs = GROUPS[group].filter((t) => t.show(v));
  if (tabs.length < 2) return null;
  return (
    <nav key={group} aria-label="Section" className="glide-track no-scrollbar relative -mt-1 mb-5 flex gap-1 overflow-x-auto border-b border-line">
      <Glide on={pathname} line className="h-0.5 bg-ink" />
      {tabs.map((t) => {
        const on = t.href === pathname;
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={on ? "page" : undefined}
            data-glide-on={on ? "" : undefined}
            className={cn("-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13.5px] font-medium transition-colors", on ? "border-ink text-ink" : "border-transparent text-ink-muted hover:text-ink")}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
