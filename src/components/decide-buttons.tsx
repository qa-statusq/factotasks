"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { Tick } from "@/components/ui/motion";

export type Verdict = "ok" | "back";

/** What was just decided, per request, while its row is still on screen (forgotten once the row has gone). */
export function useVerdicts(shown: string[]): [Record<string, Verdict>, (id: string, v: Verdict) => void] {
  const [map, setMap] = useState<Record<string, Verdict>>({});
  const gone = Object.keys(map).filter((id) => !shown.includes(id));
  if (gone.length) setMap(Object.fromEntries(Object.entries(map).filter(([id]) => shown.includes(id))));
  return [map, (id, v) => setMap((m) => ({ ...m, [id]: v }))];
}

/** Send back / Approve; once decided, the answer in their place while the row folds away. */
export function DecideButtons({ busy, verdict, approve = "Approve", onDecide }: { busy: boolean; verdict?: Verdict; approve?: string; onDecide: (action: "approve" | "reject") => void }) {
  if (verdict)
    return (
      <span className={`inline-flex h-8 items-center gap-1.5 whitespace-nowrap px-3 text-[13px] font-semibold ${verdict === "ok" ? "text-emerald-700" : "text-amber-700"}`}>
        {verdict === "ok" && <Tick size={15} draw />}
        {verdict === "ok" ? "Approved" : "Sent back"}
      </span>
    );
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => onDecide("reject")} disabled={busy}>
        Send back
      </Button>
      <Button size="sm" onClick={() => onDecide("approve")} disabled={busy}>
        {busy ? <Spinner /> : approve}
      </Button>
    </>
  );
}
