"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { useCachedFetch } from "@/lib/client-cache";
import { useSession } from "@/components/providers/session-provider";
import { LoadError, EmptyState } from "@/components/ui/misc";
import { PanelSkeleton } from "@/components/ui/skeleton";
import type { AppReport } from "@/lib/insights/build";
import { Report } from "@/components/insights/app-report";
import { NotSetUp } from "@/components/insights/shared";

type Payload = ({ configured: true } & AppReport) | { configured: false; reason?: string };

export default function AppInsightsPage() {
  return (
    <Suspense fallback={<PanelSkeleton />}>
      <AppInsights />
    </Suspense>
  );
}

function AppInsights() {
  const { slug } = useParams<{ slug: string }>();
  const sp = useSearchParams();
  const router = useRouter();
  const m = sp.get("m");
  const { isAdmin } = useSession();
  const url = `/api/insights/${encodeURIComponent(slug)}${m ? `?m=${m}` : ""}`;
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
  if (loading && !data) return <div className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6"><PanelSkeleton /></div>;
  if (error && !data)
    return (
      <div className="px-4 py-10">
        {(error as { status?: number }).status === 404 ? <EmptyState title="No report for this app" description="It isn't in the ledger, or it isn't one of your apps." action={<Link href="/insights" className="text-sm font-medium text-ink underline">Back to Insights</Link>} /> : <LoadError onRetry={refresh} />}
      </div>
    );
  if (!data) return null;
  if (!data.configured) return <NotSetUp admin={isAdmin} reason={data.reason} />;
  return <Report r={data} onRefresh={reread} busy={busy} setMonth={(mm) => router.replace(mm === data.months[0] ? `/insights/${slug}` : `/insights/${slug}?m=${mm}`, { scroll: false })} />;
}

