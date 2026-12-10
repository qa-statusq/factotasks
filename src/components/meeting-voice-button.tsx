"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { IconMic, IconTasks } from "@/components/ui/icons";
import { useCachedFetch } from "@/lib/client-cache";
import type { ActionDraftsPack } from "@/app/api/meetings/[id]/action-drafts/route";

const VoiceTasksSheet = dynamic(() => import("@/components/meeting-voice-tasks").then((m) => m.VoiceTasksSheet));

type MeetingRef = { id: string; title: string; series_id?: string | null; app_ids?: string[] | null };

/**
 * "Voice tasks" on a meeting (admins and meeting managers): speak or paste the tasks, check, create
 * all. Next to it, once the recording's action items are final, "Tasks from action items".
 */
export function VoiceTasksButton({ meeting, seriesName, onCreated }: { meeting: MeetingRef; seriesName: string | null; onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)} title="Speak or paste the tasks given in this meeting — check them, then create them all">
        <IconMic size={13} /> Voice tasks
      </Button>
      <ActionItemTasksButton meeting={meeting} seriesName={seriesName} onCreated={onCreated} />
      {open && <VoiceTasksSheet meeting={{ ...meeting, series_id: meeting.series_id ?? null }} seriesName={seriesName} onClose={() => setOpen(false)} onCreated={onCreated} />}
    </>
  );
}

/**
 * "Tasks from action items": shown only once every ready recording of the meeting has its action
 * items done and something is left to create (the server checks the same and that the person is an
 * admin or one of the meeting's MOM editors). Opens the voice-tasks review list, pre-filled.
 */
export function ActionItemTasksButton({ meeting, seriesName, onCreated }: { meeting: MeetingRef; seriesName: string | null; onCreated: () => void }) {
  const key = `/api/meetings/${meeting.id}/action-drafts`;
  const { data, refresh } = useCachedFetch<ActionDraftsPack>(key);
  const [open, setOpen] = useState(false);
  const drafts = data?.drafts ?? [];
  const show = !!data?.final && drafts.length > 0;
  if (!show && !open) return null;
  return (
    <>
      {show && (
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)} title="Make tasks from what the recording heard — check them, then create them all">
          <IconTasks size={13} /> Tasks from action items
          <span className="rounded-full bg-canvas px-1.5 text-[11px] font-semibold tabular-nums text-ink-muted ring-1 ring-inset ring-line">{drafts.length}</span>
        </Button>
      )}
      {open && (
        <VoiceTasksSheet
          meeting={{ ...meeting, series_id: meeting.series_id ?? null }}
          seriesName={seriesName}
          source="actions"
          actionDrafts={drafts}
          onClose={() => {
            setOpen(false);
            refresh();
          }}
          onCreated={() => {
            refresh();
            onCreated();
          }}
        />
      )}
    </>
  );
}
