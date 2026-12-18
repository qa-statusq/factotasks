"use client";

import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { PageHeader, LoadError, EmptyState } from "@/components/ui/misc";
import { ListSkeleton } from "@/components/ui/skeleton";
import { Segmented } from "@/components/ui/segmented";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch } from "@/lib/client-cache";
import { useDocumentTitle } from "@/lib/use-document-title";
import { fmtYmd } from "@/lib/time";
import { IconUsers } from "@/components/ui/icons";
import { StandupForm, StandupTeamGrid, type StandupData } from "@/components/standup-card";

type Data = StandupData;

export default function StandupPage() {
  return (
    <Suspense fallback={<ListSkeleton rows={4} />}>
      <Standup />
    </Suspense>
  );
}

function Standup() {
  useDocumentTitle("Standup · FactoTasks");
  const { isAdmin } = useSession();
  const sp = useSearchParams();
  const router = useRouter();
  const view = isAdmin && sp.get("view") === "team" ? "team" : "mine";
  const { data, loading, error, refresh } = useCachedFetch<Data>("/api/standup");

  return (
    <div className="flex flex-col gap-5 animate-fade-in">
      <PageHeader
        title="Standup"
        description={data ? `${fmtYmd(data.day, { weekday: true, month: "long" })} — what you're on today, anything in your way, what got done. Your app groups see it at 11:30.` : "What you're on today, in 20 seconds."}
        actions={
          isAdmin ? (
            <Segmented
              value={view}
              onChange={(v) => router.replace(v === "team" ? "/standup?view=team" : "/standup")}
              options={[
                { value: "mine", label: "Mine" },
                { value: "team", label: "Team today" },
              ]}
              aria-label="Whose standup"
            />
          ) : undefined
        }
      />
      {loading && !data ? (
        <ListSkeleton rows={4} />
      ) : error && !data ? (
        <LoadError onRetry={refresh} />
      ) : !data ? null : view === "team" ? (
        data.team?.length ? <StandupTeamGrid rows={data.team} /> : <EmptyState icon={<IconUsers size={20} />} title="No one to show" />
      ) : (
        <>
          {!data.on && <p className="rounded-xl border border-line bg-canvas px-4 py-2.5 text-[12.5px] text-ink-muted">The daily standup isn&apos;t switched on{isAdmin ? " (Settings → Tasks)" : ""}, so nothing is posted to the groups — you can still note your day here.</p>}
          <section className="rounded-2xl border border-line bg-surface">
            <StandupForm data={data} onSaved={refresh} />
          </section>
        </>
      )}
    </div>
  );
}
