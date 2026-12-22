"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { StatCard } from "@/components/ui/misc";
import { useCachedFetch } from "@/lib/client-cache";
import { taskRef } from "@/lib/domain";
import type { TaskCard } from "@/lib/types";

const PEEK = 4;

/** A dashboard number that opens its list; the mouse resting on it shows the first few tasks behind it. */
export function DashStat({ label, value, icon, hint, href, query }: { label: string; value: number; icon: React.ReactNode; hint: string; href: string; /** The same list, as /api/tasks filters. */ query: string }) {
  const [open, setOpen] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const later = (v: boolean, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(v), ms);
  };
  return (
    <div className="relative min-w-0" onPointerEnter={(e) => e.pointerType === "mouse" && value > 0 && later(true, 260)} onPointerLeave={() => later(false, 140)}>
      <Link href={href} className="block h-full rounded-xl transition-[transform,box-shadow] duration-200 hover:-translate-y-0.5 hover:shadow-[0_8px_22px_-8px_rgba(0,0,0,0.18)] motion-reduce:hover:translate-y-0">
        <StatCard label={label} value={value} icon={icon} hint={hint} />
      </Link>
      {open && value > 0 && <Behind query={query} href={href} total={value} />}
    </div>
  );
}

function Behind({ query, href, total }: { query: string; href: string; total: number }) {
  const { data, error } = useCachedFetch<{ tasks: TaskCard[] }>(`/api/tasks?${query}&limit=${PEEK}`);
  if (error && !data) return null;
  return (
    <div className="absolute inset-x-0 top-full z-20 pt-2">
      <div className="peek-in rounded-xl border border-line bg-surface p-1.5 shadow-pop">
        {data
          ? data.tasks.map((t) => (
              <Link key={t.id} href={`/tasks/${t.id}`} className="block rounded-lg px-2.5 py-1.5 text-[13px] leading-snug text-ink hover:bg-canvas">
                <span className="mr-1.5 whitespace-nowrap text-[12px] tabular-nums text-ink-subtle">{taskRef(t.number)}</span>
                <span className="break-words">{t.title}</span>
              </Link>
            ))
          : Array.from({ length: Math.min(PEEK, total) }, (_, i) => <span key={i} className="mx-2.5 my-2.5 block h-3 animate-pulse rounded bg-ink/[0.06]" />)}
        {data && total > PEEK && (
          <Link href={href} className="block rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-ink-muted hover:bg-canvas hover:text-ink">
            See all {total}
          </Link>
        )}
      </div>
    </div>
  );
}
