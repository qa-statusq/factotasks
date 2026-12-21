"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { LoadError } from "@/components/ui/misc";
import { PanelSkeleton } from "@/components/ui/skeleton";
import type { MainReport } from "@/lib/insights/build";
import { Report } from "@/components/insights/main-report";
import { NotSetUp } from "@/components/insights/shared";

type Payload = ({ configured: true } & MainReport) | { configured: false; reason?: string };

export default function InsightsPage() {
  return (
    <Suspense fallback={<PanelSkeleton />}>
      <Insights />
    </Suspense>
  );
}

function Insights() {
  const sp = useSearchParams();
  const router = useRouter();
  const m = sp.get("m");
  const url = `/api/insights${m ? `?m=${m}` : ""}`;
  const { data, loading, error, refresh } = useCachedFetch<Payload>(url);
  const [busy, setBusy] = useState(false);
  const reread = async () => {
    setBusy(true);
    try {
      await fetch(`${url}${url.includes("?") ? "&" : "?"}fresh=1`, { cache: "no-store" });
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const { isAdmin } = useSession();
  if (loading && !data) return <div className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6"><PanelSkeleton /></div>;
  if (error && !data) return <div className="px-4 py-10"><LoadError onRetry={refresh} /></div>;
  if (!data) return null;
  if (!data.configured) return <NotSetUp admin={isAdmin} reason={data.reason} />;
  return <Report r={data} onRefresh={reread} busy={busy} setMonth={(mm) => router.replace(mm === data.months[0] ? "/insights" : `/insights?m=${mm}`, { scroll: false })} />;
}
