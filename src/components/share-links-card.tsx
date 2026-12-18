"use client";

import { useState } from "react";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson, deleteJson } from "@/lib/http";
import { copyText } from "@/lib/compat";
import { fmtDateTime } from "@/lib/time";
import { IconCopy, IconLink, IconPlus, IconX } from "@/components/ui/icons";
import type { ShareLinkRow } from "@/app/api/apps/[id]/share-links/route";

/**
 * Client / stakeholder links for one app (admins): a read-only release page with no sign-in.
 * The full link is shown once, right after it is made (only its hash is kept).
 */
export function ShareLinksCard({ appId, appName }: { appId: string; appName: string }) {
  const url = `/api/apps/${appId}/share-links`;
  const { data, error, refresh } = useCachedFetch<{ links: ShareLinkRow[] }>(url);
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);

  const create = async () => {
    if (busy) return;
    setBusy(true);
    const r = await postJson<{ path?: string; error?: string }>(url, { label });
    setBusy(false);
    if (!r.ok || !r.data?.path) return toast(r.data?.error || "Couldn't make the link", "error");
    const full = `${window.location.origin}${r.data.path}`;
    setFresh(full);
    setLabel("");
    toast((await copyText(full)) ? "Link made and copied" : "Link made — copy it below", "success");
    mutate(url);
    refresh();
  };

  const revoke = async (l: ShareLinkRow) => {
    if (!(await confirm({ title: "Switch this link off?", message: `Anyone opening it will see “This link isn't active”. ${l.label ? `(${l.label}) ` : ""}This can't be undone — you can make a new link any time.`, confirmLabel: "Switch off" }))) return;
    const r = await deleteJson(`${url}?link=${l.id}`);
    if (!r.ok) return toast(r.data?.error || "Couldn't switch it off", "error");
    toast("Link switched off");
    mutate(url);
    refresh();
  };

  const live = (data?.links ?? []).filter((l) => !l.revoked_at);
  return (
    // Full width of the settings grid: on its own in one column it left an empty half beside it.
    // Wide screens: making a link on the left, the live links on the right; stacked below lg.
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>Client links</CardTitle>
      </CardHeader>
      <CardBody className="grid grid-cols-1 gap-x-8 gap-y-3 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
        <p className="text-[12.5px] text-ink-muted">A read-only page for a client or stakeholder — no sign-in. It shows {appName}&apos;s live versions, release dates, what users were told, and how far the next version is. Never task names, people or anything internal.</p>
        <div className="flex min-w-0 gap-2">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder="Who is it for? (optional)" className="min-w-0 flex-1" aria-label="Who the link is for" onKeyDown={(e) => e.key === "Enter" && void create()} />
          <Button size="sm" onClick={() => void create()} disabled={busy} className="shrink-0">
            <IconPlus size={14} /> <span className="max-[400px]:sr-only">Make link</span>
          </Button>
        </div>
        {fresh && (
          <div className="flex min-w-0 items-center gap-2 rounded-lg border border-emerald-300/60 bg-emerald-50 px-3 py-2 dark:border-emerald-500/30 dark:bg-emerald-500/10">
            <IconLink size={14} className="shrink-0 text-emerald-700 dark:text-emerald-300" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={fresh}>{fresh}</span>
            <button type="button" className="grid h-7 w-7 shrink-0 place-items-center rounded-md hover:bg-ink/[0.05]" title="Copy" onClick={async () => { const ok = await copyText(fresh); toast(ok ? "Copied" : "Couldn't copy", ok ? "success" : "error"); }}>
              <IconCopy size={14} />
            </button>
            <button type="button" className="grid h-7 w-7 shrink-0 place-items-center rounded-md hover:bg-ink/[0.05]" title="Hide" onClick={() => setFresh(null)}>
              <IconX size={13} />
            </button>
          </div>
        )}
        {fresh && <p className="-mt-1 text-[11.5px] text-ink-subtle">Copy it now — for safety the full link is shown only once.</p>}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
        <p className="text-[12px] font-semibold text-ink-subtle">Live links</p>
        {error && !data ? (
          <p className="text-[12.5px] text-ink-muted">Client links aren&apos;t available yet (the database update 069 may be missing).</p>
        ) : live.length ? (
          <ul className="flex flex-col divide-y divide-line/70 rounded-lg border border-line">
            {live.map((l) => (
              <li key={l.id} className="flex min-w-0 items-center gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-ink">{l.label || "Client link"}</p>
                  <p className="truncate text-[11.5px] text-ink-subtle">
                    Made {fmtDateTime(l.created_at)} · {l.views} view{l.views === 1 ? "" : "s"}{l.last_viewed_at ? ` · last ${fmtDateTime(l.last_viewed_at)}` : ""}
                  </p>
                </div>
                <Button variant="secondary" size="sm" onClick={() => void revoke(l)} className="shrink-0">
                  Switch off
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          data && <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12.5px] text-ink-subtle">No live links yet.</p>
        )}
        </div>
      </CardBody>
    </Card>
  );
}
