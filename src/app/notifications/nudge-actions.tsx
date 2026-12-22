"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { postJson } from "@/lib/http";
import { mutatePrefix } from "@/lib/client-cache";

/** Answers already given, per notification (kept on this device so the buttons don't come back). */
const STORE = "ft_nudge_answers";
type Answer = "still" | "blocked" | "done" | "requested";

function readAnswers(): Record<string, Answer> {
  try {
    return JSON.parse(localStorage.getItem(STORE) || "{}") as Record<string, Answer>;
  } catch {
    return {};
  }
}
function saveAnswer(id: string, a: Answer) {
  try {
    const all = readAnswers();
    all[id] = a;
    // Keep the newest 100.
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete all[k];
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    /* private mode: the answer still went through */
  }
}

const DONE_TEXT: Record<Answer, string> = {
  still: "Noted — we won't ask again for a few days.",
  blocked: "Marked on hold.",
  done: "Marked done.",
  requested: "Sent to an admin for approval.",
};

/**
 * Quick answers on a "Still working on T-123?" nudge (056): Still on it (a touch, nothing else
 * changes), Blocked (→ On hold) and Done — both through the normal status route, so the
 * approval policy decides whether it applies now or waits for an admin.
 */
export function NudgeActions({ notificationId, taskId, onAnswered }: { notificationId: string; taskId: string; onAnswered?: () => void }) {
  const { toast } = useToast();
  const [answer, setAnswer] = useState<Answer | null>(() => (typeof window === "undefined" ? null : readAnswers()[notificationId] ?? null));
  const [busy, setBusy] = useState<"still" | "blocked" | "done" | null>(null);

  async function act(kind: "still" | "blocked" | "done") {
    if (busy) return;
    setBusy(kind);
    const res =
      kind === "still"
        ? await postJson(`/api/tasks/${taskId}/still-on-it`, {})
        : await postJson<{ mode?: "applied" | "requested"; error?: string }>(`/api/tasks/${taskId}/status`, {
            status: kind === "blocked" ? "on_hold" : "done",
            note: kind === "blocked" ? "Blocked (answered from a check-in)" : null,
          });
    setBusy(null);
    if (!res.ok) {
      toast(res.data?.error || "Couldn't save your answer", "error");
      return;
    }
    const a: Answer = kind !== "still" && (res.data as { mode?: string } | null)?.mode === "requested" ? "requested" : kind;
    saveAnswer(notificationId, a);
    setAnswer(a);
    onAnswered?.();
    // Task screens pick the change up at once instead of on the next poll.
    if (kind !== "still") mutatePrefix("/api/tasks");
  }

  if (answer) return <p className="text-xs text-ink-subtle">{DONE_TEXT[answer]}</p>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="secondary" onClick={() => act("still")} disabled={!!busy}>
        {busy === "still" ? <Spinner /> : "Still on it"}
      </Button>
      <Button size="sm" variant="warning" onClick={() => act("blocked")} disabled={!!busy}>
        {busy === "blocked" ? <Spinner /> : "Blocked"}
      </Button>
      <Button size="sm" variant="success" onClick={() => act("done")} disabled={!!busy}>
        {busy === "done" ? <Spinner /> : "Done"}
      </Button>
    </div>
  );
}
