"use client";

import { useState } from "react";
import Link from "next/link";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { Dropdown } from "@/components/ui/dropdown";
import { LoadError, Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { timeoutSignal } from "@/lib/compat";
import { useOnChange } from "@/lib/use-on-change";
import { fmtBytes } from "@/lib/format";
import { istDate } from "@/lib/time";
import { cn } from "@/lib/cn";
import type { CleanupSettings, PreviewItem, StorageUsage } from "@/lib/storage-cleanup";

interface StorageData {
  ready: boolean;
  settings: CleanupSettings;
  usage?: StorageUsage;
  preview?: { upcoming: PreviewItem[]; next: PreviewItem[] };
  storage?: boolean;
}
interface OrphanScan {
  count: number;
  bytes: number;
  items: { name: string; size: number; createdTime: string; where: string }[];
  stop: string | null;
}

const KEY = "/api/storage";
const VIDEO = [
  { value: "3", label: "3 months" },
  { value: "6", label: "6 months" },
  { value: "12", label: "12 months" },
  { value: "24", label: "24 months" },
  { value: "0", label: "Never" },
];
const FILE = [
  { value: "6", label: "6 months after the task closes" },
  { value: "12", label: "12 months after the task closes" },
  { value: "24", label: "24 months after the task closes" },
  { value: "0", label: "Never" },
];
const LARGE = [
  { value: "25", label: "25 MB or more" },
  { value: "50", label: "50 MB or more" },
  { value: "100", label: "100 MB or more" },
  { value: "200", label: "200 MB or more" },
];

/**
 * Settings -> Storage: what is stored, the cleanup rules (off until switched on) and, before anything
 * goes, exactly what the rules would remove and when. Saved on its own (not with the form above).
 */
export function StorageSettings() {
  const { data, loading, error, refresh } = useCachedFetch<StorageData>(KEY);
  if (loading && !data) return <Card id="storage"><CardBody><Spinner /></CardBody></Card>;
  if (error && !data) return <LoadError title="Couldn't load storage" onRetry={refresh} />;
  if (!data) return null;
  return <StorageCard data={data} />;
}

function StorageCard({ data }: { data: StorageData }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const s = data.settings;
  const [enabled, setEnabled] = useState(s.enabled);
  const [video, setVideo] = useState(String(s.video_months));
  const [file, setFile] = useState(String(s.file_months));
  const [large, setLarge] = useState(String(s.large_mb));
  const [busy, setBusy] = useState(false);
  const [scan, setScan] = useState<{ loading: boolean; result?: OrphanScan | null; error?: string } | null>(null);
  useOnChange(s, () => {
    setEnabled(s.enabled);
    setVideo(String(s.video_months));
    setFile(String(s.file_months));
    setLarge(String(s.large_mb));
  });
  const dirty = enabled !== s.enabled || video !== String(s.video_months) || file !== String(s.file_months) || large !== String(s.large_mb);
  const rulesChange = video !== String(s.video_months) || file !== String(s.file_months) || large !== String(s.large_mb);

  async function save() {
    if (busy) return;
    if (enabled && !s.enabled) {
      const ok = await confirm({
        title: "Turn storage cleanup on?",
        message: `From tonight, people get a notice 7 days before anything of theirs is removed: recording videos older than ${video === "0" ? "— (never)" : `${video} months`}, and task files of ${large} MB or more ${file === "0" ? "— (never)" : `${file} months after the task closes`}. Kept recordings are never removed. Removed files can't be brought back.`,
        confirmLabel: "Turn on",
      });
      if (!ok) return;
    }
    setBusy(true);
    const { ok, data: res } = await postJson(KEY, { enabled, video_months: Number(video), file_months: Number(file), large_mb: Number(large) }, "PATCH");
    setBusy(false);
    if (ok) {
      toast(rulesChange && enabled ? "Saved — notices go out again tonight under the new rules" : "Saved");
      mutate(KEY);
    } else toast(res?.error || "Couldn't save", "error");
  }

  async function runScan() {
    setScan({ loading: true });
    try {
      const r = await fetch(`${KEY}?orphans=1`, { cache: "no-store", signal: timeoutSignal(58_000) });
      const j = (await r.json().catch(() => null)) as (StorageData & { orphans?: OrphanScan | null; error?: string }) | null;
      setScan(r.ok && j ? { loading: false, result: j.orphans ?? null } : { loading: false, error: j?.error || "Couldn't check the drive" });
    } catch {
      setScan({ loading: false, error: "Couldn't check the drive — try again" });
    }
  }

  if (!data.ready) {
    return (
      <Card id="storage">
        <CardHeader>
          <CardTitle>Storage</CardTitle>
        </CardHeader>
        <CardBody>
          <p className="text-sm text-ink-muted">Storage cleanup needs database migration 065. Run it in the database, then reload this page.</p>
        </CardBody>
      </Card>
    );
  }
  const u = data.usage!;
  const total = u.recordings.bytes + u.taskFiles.bytes + u.meetingFiles.bytes + u.chatFiles.bytes;
  const upcoming = data.preview?.upcoming ?? [];
  const next = data.preview?.next ?? [];

  return (
    <Card id="storage" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Storage</CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-5">
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-ink">In use</h3>
            <span className="text-[12px] tabular-nums text-ink-subtle">{fmtBytes(total)} in all</span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Usage label="Recording videos" count={u.recordings.count} bytes={u.recordings.bytes} total={total} />
            <Usage label="Task files" count={u.taskFiles.count} bytes={u.taskFiles.bytes} total={total} />
            <Usage label="Meeting files" count={u.meetingFiles.count} bytes={u.meetingFiles.bytes} total={total} />
            <Usage label="Chat files" count={u.chatFiles.count} bytes={u.chatFiles.bytes} total={total} />
          </div>
          {(u.videosRemoved.count > 0 || u.removedTaskFiles.count > 0) && (
            <p className="mt-2 text-[12px] text-ink-subtle">
              Freed so far: {u.videosRemoved.count} recording video{u.videosRemoved.count === 1 ? "" : "s"} ({fmtBytes(u.videosRemoved.bytes)}) and {u.removedTaskFiles.count} task file{u.removedTaskFiles.count === 1 ? "" : "s"} ({fmtBytes(u.removedTaskFiles.bytes)}).
            </p>
          )}
        </div>

        <div className="flex flex-col gap-4 border-t border-line/80 pt-4">
          <Switch checked={enabled} onChange={setEnabled} label="Clean up old files automatically" description="Off: nothing is ever removed. On: every night, the rules below — always after a notice 7 days before (Inbox and push) to the person who recorded and to admins." />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Remove recording videos after" hint="Counted from the recording day. The recording, its action items, decisions and what was discussed when stay. Recordings marked Keep (pin on the recording) are never removed.">
              <Dropdown value={video} onChange={setVideo} options={VIDEO} className="sm:max-w-xs" />
            </Field>
            <Field label="Remove large task files" hint="Only on tasks that are Done or Cancelled; reopening a task stops the clock. The task keeps a line with the file's name. Screenshots and documents under the size stay forever.">
              <div className="flex flex-col gap-2">
                <Dropdown value={file} onChange={setFile} options={FILE} className="sm:max-w-xs" />
                <Dropdown value={large} onChange={setLarge} options={LARGE} disabled={file === "0"} className="sm:max-w-xs" />
              </div>
            </Field>
          </div>
          <p className="text-[12px] leading-relaxed text-ink-subtle">
            Also, when on: recordings that failed to upload go after 7 days, and once a month files on the drive that nothing in the panel uses any more (older than 7 days, written by the panel) are removed. Every removal is listed in Activity. Old sign-ins, login attempts and reminders of closed tasks are tidied every day either way.
          </p>
          <div className="flex justify-end">
            <Button onClick={save} disabled={!dirty || busy}>
              {busy ? <Spinner /> : "Save storage rules"}
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-line/80 pt-4">
          <h3 className="text-[13px] font-semibold text-ink">What the rules remove next {!s.enabled && <span className="font-normal text-ink-subtle">· preview — cleanup is off, nothing is removed</span>}</h3>
          {dirty && <p className="text-[12px] text-amber-700">Save to see the preview for the changed rules.</p>}
          <PreviewList title="Notice already sent" hint="Removed on the day shown, unless kept" items={upcoming} on={s.enabled} />
          <PreviewList title={s.enabled ? "Notice goes out tonight" : "Would get a notice"} hint="Removed 7 days after the notice" items={next} on={s.enabled} />
          {!upcoming.length && !next.length && <p className="text-[12.5px] text-ink-subtle">Nothing is due — every recording and file is within the limits.</p>}
        </div>

        <div className="flex flex-col gap-2 border-t border-line/80 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-ink">Leftover files on the drive</h3>
            <Button variant="secondary" size="sm" onClick={runScan} disabled={scan?.loading || data.storage === false}>
              {scan?.loading ? <Spinner className="h-3.5 w-3.5" /> : null} Check now
            </Button>
          </div>
          <p className="text-[12px] text-ink-subtle">Files that nothing in the panel points to — an upload that never finished, or a delete that didn&apos;t go through. Checking removes nothing.</p>
          {scan?.error && <p className="text-[12.5px] text-red-600">{scan.error}</p>}
          {scan?.result === null && <p className="text-[12.5px] text-ink-subtle">File storage isn&apos;t set up on this server.</p>}
          {scan?.result && (
            scan.result.stop ? (
              <p className="text-[12.5px] text-amber-700">{scan.result.stop}</p>
            ) : !scan.result.count ? (
              <p className="text-[12.5px] text-ink-muted">No leftover files — the drive and the panel match.</p>
            ) : (
              <div className="rounded-lg border border-line">
                <p className="border-b border-line/80 px-3 py-2 text-[12.5px] text-ink">
                  {scan.result.count} leftover file{scan.result.count === 1 ? "" : "s"} · {fmtBytes(scan.result.bytes)} {s.enabled ? "— removed with the next monthly sweep" : "— removed once cleanup is on"}
                </p>
                <ul className="max-h-60 divide-y divide-line/60 overflow-y-auto">
                  {scan.result.items.map((o, i) => (
                    <li key={i} className="flex items-center justify-between gap-3 px-3 py-1.5 text-[12px]">
                      <span className="min-w-0 truncate text-ink-muted" title={o.name}>{o.name}</span>
                      <span className="shrink-0 tabular-nums text-ink-subtle">{o.where} · {fmtBytes(o.size)} · {istDate(o.createdTime)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )
          )}
        </div>
      </CardBody>
    </Card>
  );
}

function Usage({ label, count, bytes, total }: { label: string; count: number; bytes: number; total: number }) {
  const pct = total ? Math.round((bytes / total) * 100) : 0;
  return (
    <div className="rounded-lg border border-line bg-canvas/50 px-3 py-2.5">
      <div className="text-[11.5px] text-ink-subtle">{label}</div>
      <div className="mt-0.5 text-[15px] font-semibold tabular-nums text-ink">{fmtBytes(bytes)}</div>
      <div className="text-[11px] tabular-nums text-ink-subtle">
        {count} file{count === 1 ? "" : "s"}
        {total ? ` · ${pct}%` : ""}
      </div>
    </div>
  );
}

function PreviewList({ title, hint, items, on }: { title: string; hint: string; items: PreviewItem[]; on: boolean }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, 8);
  const bytes = items.reduce((n, i) => n + i.bytes, 0);
  return (
    <div className="rounded-lg border border-line">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line/80 px-3 py-2">
        <span className="text-[12.5px] font-medium text-ink">
          {title} · {items.length} · {fmtBytes(bytes)}
        </span>
        <span className="text-[11.5px] text-ink-subtle">{hint}</span>
      </div>
      <ul className="divide-y divide-line/60">
        {shown.map((i) => (
          <li key={`${i.kind}-${i.id}`} className="flex items-center gap-3 px-3 py-2 text-[12.5px]">
            <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold", i.kind === "video" ? "bg-brand-50 text-brand-700" : i.kind === "file" ? "bg-canvas text-ink-muted ring-1 ring-inset ring-line" : "bg-red-50 text-red-700")}>
              {i.kind === "video" ? "Video" : i.kind === "file" ? "File" : "Failed"}
            </span>
            <span className="min-w-0 flex-1">
              <Link href={i.href} className="line-clamp-1 break-all text-ink hover:text-brand-700" title={i.title}>
                {i.title}
              </Link>
              <span className="line-clamp-1 text-[11.5px] text-ink-subtle">{i.detail}</span>
            </span>
            <span className="shrink-0 text-right text-[11.5px] tabular-nums text-ink-subtle">
              {fmtBytes(i.bytes)}
              <br />
              {i.on ? (on ? i.on : `from ${i.on}`) : on ? "tonight" : "first run"}
            </span>
          </li>
        ))}
      </ul>
      {items.length > 8 && (
        <button type="button" onClick={() => setAll((v) => !v)} className="w-full border-t border-line/80 px-3 py-1.5 text-[12px] font-medium text-brand-700 hover:bg-canvas">
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}
