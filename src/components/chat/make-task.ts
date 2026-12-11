"use client";

import { useCallback } from "react";
import { useTaskComposer } from "@/components/task-composer";
import { useToast } from "@/components/ui/toast";
import { postJson } from "@/lib/http";
import { chatState, hideTaskChip } from "@/lib/chat/client";
import type { TaskSuggestion } from "@/lib/chat/task-suggest";
import type { ChatMessage } from "@/lib/chat/types";
import { refreshTaskCards } from "@/components/chat/task-cards";
import { zohoIdsIn } from "@/lib/zoho";

/**
 * "Make a task" from a chat message: the task form opens with the message as the title (a long one is
 * flagged there, and "Make title & details" splits it), the app group's app as where it ships. Once the
 * task is made, the message's files are copied onto it and a comment links back to the message.
 * `prefill` ("Create task?" chip): the AI's reading of the message — title, details, people, app, due, type.
 */
export function useMakeTask(chatId: string) {
  const composer = useTaskComposer();
  const { toast } = useToast();
  return useCallback(
    (m: ChatMessage, prefill?: TaskSuggestion | null) => {
      const appId = prefill?.app_id ?? chatState().details[chatId]?.extras?.app?.id ?? null;
      const text = m.body.replace(/\s+\n/g, "\n").trim();
      const files = m.attachments.map((a) => a.id);
      composer.open({
        title: prefill?.title || text || (m.attachments.length === 1 ? m.attachments[0].file_name : ""),
        description: prefill?.description || undefined,
        app_id: appId,
        assignee_ids: prefill?.assignee_ids.length ? prefill.assignee_ids : undefined,
        due_date: prefill?.due_date ?? undefined,
        type: prefill?.type ?? undefined,
        zoho_ids: zohoIdsIn(text),
        onCreated: (task) => {
          // The "Create task?" chip goes once the message became a task: here at once, and for everyone else when
          // the server writes the task's number into the message (below, with the files).
          hideTaskChip(m.id);
          const link = `${window.location.origin}/chat/${chatId}?m=${m.seq}`;
          void (async () => {
            const [copied] = await Promise.all([
              postJson<{ copied?: number; failed?: number; linked?: boolean; error?: string }>(`/api/tasks/${task.id}/attachments/from-chat`, { chat_id: chatId, ids: files, message_id: m.id }),
              postJson(`/api/tasks/${task.id}/comments`, { body: `Made from a chat message: ${link}` }),
            ]);
            if (files.length && (!copied.ok || copied.data?.failed)) toast("The task was made, but some of the message's files couldn't be copied to it", "error");
            refreshTaskCards([task.number]);
          })();
        },
      });
    },
    [chatId, composer, toast]
  );
}
