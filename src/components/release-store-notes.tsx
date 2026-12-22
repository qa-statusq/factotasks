"use client";

import { LinkedText } from "@/components/ui/rich-text";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/field";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { cn } from "@/lib/cn";
import { IconSparkle, IconCopy, IconEdit } from "@/components/ui/icons";
import type { Release } from "@/lib/types";

interface NotesData {
  notes: string | null;
  updated_at: string | null;
  setup: boolean;
  ai: boolean;
  /** These notes were written by the AI and nobody edited them since. */
  ai_written?: boolean;
  /** Who saved them by hand (shown as "Reviewed by …"). */
  reviewed_by?: string | null;
  can_edit: boolean;
}

/** Google Play's "What's new" limit (App Store allows 4000). */
const PLAY_MAX = 500;
const MAX = 4000;

/**
 * "What's new" for the store listing: written from the version's done tasks (AI when set up, else the
 * task titles), then edited by hand and copied into Play Console / App Store Connect. Hidden until the
 * server has the database update for it.
 */
export function ReleaseStoreNotes({ release: r }: { release: Release }) {
  const { toast } = useToast();
  const { confirm } = useDialog();
  const key = `/api/releases/${r.id}/store-notes`;
  const { data } = useCachedFetch<NotesData>(key);
  const [busy, setBusy] = useState<null | "generate" | "save">(null);
  const [draft, setDraft] = useState<string | null>(null);
  if (!data?.setup) return null;
  const notes = data.notes ?? "";
  const limit = r.platform === "android" ? PLAY_MAX : MAX;
  const doneCount = (r.tasks ?? []).filter((t) => t.status === "done" || !!t.released_at).length;

  async function generate() {
    if (busy) return;
    if (notes && !(await confirm({ title: "Write the notes again?", message: "The current notes, with any edits, are replaced by new ones from the done tasks.", confirmLabel: "Write again" }))) return;
    setBusy("generate");
    const { ok, data: res } = await postJson<{ error?: string; notes?: string; updated_at?: string; ai?: boolean; ai_written?: boolean }>(key, {}, "POST", 60_000);
    setBusy(null);
    if (ok && res?.notes) {
      mutate(key, { ...data!, notes: res.notes, updated_at: res.updated_at ?? null, ai_written: !!res.ai_written, reviewed_by: null });
      setDraft(null);
      toast("Release notes written", "success", res.ai ? "Check them before you paste them into the store." : "Made from the task titles — edit them to read well for users.");
    } else toast(res?.error || "Couldn't write the notes", "error");
  }

  async function save() {
    if (busy || draft === null) return;
    setBusy("save");
    const { ok, data: res } = await postJson<{ error?: string; notes?: string | null; updated_at?: string | null; reviewed_by?: string | null }>(key, { notes: draft }, "PATCH");
    setBusy(null);
    if (ok) {
      mutate(key, { ...data!, notes: res?.notes ?? null, updated_at: res?.updated_at ?? null, ai_written: false, reviewed_by: res?.reviewed_by ?? null });
      setDraft(null);
      toast("Release notes saved");
    } else toast(res?.error || "Couldn't save the notes", "error");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(notes);
      toast("Copied");
    } catch {
      toast("Couldn't copy — select the text instead", "error");
    }
  }

  return (
    <section>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-medium text-ink-muted">
          What&rsquo;s new <span className="font-normal text-ink-subtle">· for the store</span>
        </h3>
        {draft === null && notes && (data.ai_written || data.reviewed_by) && (
          <span className="rounded border border-line px-1.5 py-px text-[11px] font-medium text-ink-muted" title={data.ai_written ? "Written by AI from the done tasks; nobody has edited it yet" : undefined}>
            {data.ai_written ? "AI summary" : `Reviewed by ${data.reviewed_by}`}
          </span>
        )}
        {draft === null && (
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {notes && (
              <Button variant="secondary" size="sm" onClick={copy}>
                <IconCopy size={13} /> Copy
              </Button>
            )}
            {data.can_edit && notes && (
              <Button variant="secondary" size="sm" onClick={() => setDraft(notes)} disabled={!!busy}>
                <IconEdit size={13} /> Edit
              </Button>
            )}
            {data.can_edit && (
              <Button variant="secondary" size="sm" onClick={generate} disabled={!!busy || doneCount === 0} title={doneCount === 0 ? "Notes are written from the done tasks in this version" : undefined}>
                {busy === "generate" ? <Spinner /> : <IconSparkle size={13} />} {notes ? "Write again" : "Write notes"}
              </Button>
            )}
          </div>
        )}
      </div>
      {draft !== null ? (
        <div className="flex flex-col gap-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={5} maxLength={MAX} autoFocus placeholder="• What users get in this version" />
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("text-[11.5px] tabular-nums", draft.length > limit ? "text-red-600" : "text-ink-subtle")}>
              {draft.length}/{limit}
              {draft.length > limit && r.platform === "android" ? " · too long for Google Play" : ""}
            </span>
            <div className="ml-auto flex gap-2">
              <Button variant="secondary" size="sm" onClick={() => setDraft(null)} disabled={busy === "save"}>
                Cancel
              </Button>
              <Button size="sm" onClick={save} disabled={!!busy || draft === notes}>
                {busy === "save" ? <Spinner /> : null} Save
              </Button>
            </div>
          </div>
        </div>
      ) : notes ? (
        <div className="rounded-xl border border-line bg-canvas/60 px-3.5 py-2.5">
          <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink [overflow-wrap:anywhere]"><LinkedText text={notes} /></p>
          {r.platform === "android" && notes.length > PLAY_MAX && <p className="mt-1.5 text-[11.5px] text-red-600">{notes.length}/{PLAY_MAX} — too long for Google Play.</p>}
        </div>
      ) : (
        <p className="text-sm text-ink-subtle">
          {doneCount === 0 ? "Written from the done tasks in this version — none are done yet." : data.can_edit ? `Not written yet. ${data.ai ? "The AI writes short notes for users" : "The task titles become a list"} from the ${doneCount} done task${doneCount === 1 ? "" : "s"}.` : "Not written yet."}
        </p>
      )}
    </section>
  );
}
