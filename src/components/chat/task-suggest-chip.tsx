"use client";

import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { IconTasks, IconX } from "@/components/ui/icons";
import { hideTaskChip, useTaskChipHidden } from "@/lib/chat/client";
import { looksLikeTask, type SuggestPerson } from "@/lib/chat/task-suggest";
import type { ChatMember, ChatMessage } from "@/lib/chat/types";

/** Offered only on messages from the last week (older work is either done or already a task). */
const OFFER_FOR_MS = 7 * 86_400_000;
const isRecent = (iso: string) => Date.now() - Date.parse(iso) < OFFER_FOR_MS;

// The people list per members map (the map is kept the same while the members are).
const peopleCache = new WeakMap<Map<string, ChatMember>, SuggestPerson[]>();
function peopleOf(members: Map<string, ChatMember>): SuggestPerson[] {
  let p = peopleCache.get(members);
  if (!p) {
    p = [...members.values()].filter((x) => x.is_active !== false).map((x) => ({ id: x.id, first_name: x.first_name }));
    peopleCache.set(members, p);
  }
  return p;
}

/**
 * "Create task?" under a message that reads like work given to someone. Decided in the browser from the
 * words alone; a click asks the server once (AI) and opens the task form filled in. Dismissed per message.
 */
export function TaskSuggestChip({ m, members, meId, mine, onSuggest }: { m: ChatMessage; members: Map<string, ChatMember>; meId: string | null; mine: boolean; onSuggest: (m: ChatMessage) => Promise<void> }) {
  const offer = useMemo(() => isRecent(m.created_at) && looksLikeTask(m, peopleOf(members), meId), [m, members, meId]);
  return offer ? <Chip m={m} mine={mine} onSuggest={onSuggest} /> : null;
}

function Chip({ m, mine, onSuggest }: { m: ChatMessage; mine: boolean; onSuggest: (m: ChatMessage) => Promise<void> }) {
  const hidden = useTaskChipHidden(m.id);
  const [busy, setBusy] = useState(false);
  if (hidden) return null;
  return (
    <span className={cn("mt-1 inline-flex h-6 items-center overflow-hidden rounded-full border border-line bg-surface text-[12px] text-ink-muted shadow-[0_1px_2px_rgba(15,23,42,0.05)]", mine && "self-end")}>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await onSuggest(m);
          } finally {
            setBusy(false);
          }
        }}
        className="inline-flex h-full items-center gap-1.5 pl-2 pr-1.5 font-medium hover:bg-canvas hover:text-ink disabled:cursor-wait"
        title="Make a task from this message — the form opens filled in for you to check"
      >
        {busy ? <span aria-hidden className="inline-block h-3 w-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" /> : <IconTasks size={12} />}
        {busy ? "Reading…" : "Create task?"}
      </button>
      <button type="button" onClick={() => hideTaskChip(m.id)} disabled={busy} className="grid h-full w-6 place-items-center border-l border-line text-ink-subtle hover:bg-canvas hover:text-ink" aria-label="Hide the task suggestion" title="Not a task">
        <IconX size={10} />
      </button>
    </span>
  );
}
