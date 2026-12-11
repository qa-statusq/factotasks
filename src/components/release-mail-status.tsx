"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { fmtDateTime } from "@/lib/time";

type Status = {
  schema: boolean;
  ready?: boolean;
  released?: boolean;
  recent?: boolean;
  on?: boolean;
  list?: number;
  sent_at?: string | null;
  sent_to?: number | null;
  tries?: number;
  error?: string | null;
  cut_off?: boolean;
  maybe_sent?: boolean;
};

/** In the release sheet (admins, released versions): did the release email go out, and "Send again". */
export function ReleaseMailStatus({ releaseId }: { releaseId: string }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { data, refresh } = useCachedFetch<Status>(
    `/api/releases/${releaseId}/mail`,
  );
  const [busy, setBusy] = useState(false);
  if (!data?.schema || !data.ready || !data.released) return null;

  const unsure = !data.sent_at && (data.cut_off || data.maybe_sent);
  const line =
    data.cut_off && !data.sent_at
      ? "Sending was cut off, so the email may or may not have arrived. Check an inbox on the list before sending it again."
      : data.sent_at
        ? `Emailed to ${data.sent_to ?? 0} ${data.sent_to === 1 ? "person" : "people"} on ${fmtDateTime(data.sent_at)}.`
        : data.error
          ? `The email wasn't sent: ${data.error}`
          : !data.list
            ? "Nobody is on this app's release list, so no email was sent."
            : !data.on
              ? "Release emails are off for this app."
              : data.recent
                ? "The email is on its way."
                : "No release email was sent for this version.";

  async function send() {
    if (busy) return;
    if (
      data?.sent_at &&
      !(await confirm({
        title: "Send the release email again?",
        message: `Everyone on the app's release list (${data.list}) gets it again.`,
        confirmLabel: "Send again",
      }))
    )
      return;
    if (
      unsure &&
      !(await confirm({
        title: "It may have arrived already",
        message:
          "The last send was cut off, so people may already have this email. Send it only if nobody got it.",
        confirmLabel: "Send anyway",
      }))
    )
      return;
    setBusy(true);
    const { ok, data: res } = await postJson<{ error?: string; sent?: number }>(
      `/api/releases/${releaseId}/mail`,
      {},
    );
    setBusy(false);
    if (ok)
      toast(
        `Release email sent to ${res?.sent ?? 0} ${res?.sent === 1 ? "person" : "people"}`,
      );
    else toast(res?.error || "Couldn't send the release email", "error");
    refresh();
  }

  return (
    <section className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-canvas/70 px-3 py-2">
      <span
        className={
          (data.error || data.cut_off) && !data.sent_at
            ? "min-w-0 flex-1 text-[12.5px] text-red-600"
            : "min-w-0 flex-1 text-[12.5px] text-ink-muted"
        }
      >
        {line}
      </span>
      {!!data.list && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void send()}
          disabled={busy}
        >
          {busy ? <Spinner /> : data.sent_at ? "Send again" : "Send now"}
        </Button>
      )}
    </section>
  );
}
