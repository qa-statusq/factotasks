"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { IconMic } from "@/components/ui/icons";

const VoiceTasksSheet = dynamic(() => import("@/components/meeting-voice-tasks").then((m) => m.VoiceTasksSheet));

/** "Voice tasks" on a meeting (admins and meeting managers): speak or paste the tasks, check, create all. */
export function VoiceTasksButton({
  meeting,
  seriesName,
  onCreated,
}: {
  meeting: { id: string; title: string; series_id?: string | null; app_ids?: string[] | null };
  seriesName: string | null;
  onCreated: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)} title="Speak or paste the tasks given in this meeting — check them, then create them all">
        <IconMic size={13} /> Voice tasks
      </Button>
      {open && <VoiceTasksSheet meeting={{ ...meeting, series_id: meeting.series_id ?? null }} seriesName={seriesName} onClose={() => setOpen(false)} onCreated={onCreated} />}
    </>
  );
}
