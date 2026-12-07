"use client";

import { useCallback } from "react";
import { useTaskComposer } from "@/components/task-composer";
import { useToast } from "@/components/ui/toast";
import { postJson } from "@/lib/http";
import { chatState } from "@/lib/chat/client";
import type { ChatMessage } from "@/lib/chat/types";
import { refreshTaskCards } from "@/components/chat/task-cards";

/**
 * "Make a task" from a chat message: the task form opens with the message as the title (a long one is
 * flagged there, and "Make title & details" splits it), the app group's app as where it ships. Once the
 * task is made, the message's files are copied onto it and a comment links back to the message.
 */
export function useMakeTask(chatId: string) {
  const composer = useTaskComposer();
  const { toast } = useToast();
  return useCallback(
    (m: ChatMessage) => {
      const appId = chatState().details[chatId]?.extras?.app?.id ?? null;
      const text = m.body.replace(/\s+\n/g, "\n").trim();
      const files = m.attachments.map((a) => a.id);
      composer.open({
        title: text || (m.attachments.length === 1 ? m.attachments[0].file_name : ""),
        app_id: appId,
        onCreated: (task) => {
          const link = `${window.location.origin}/chat/${chatId}?m=${m.seq}`;
          void (async () => {
            const [copied] = await Promise.all([
              files.length ? postJson<{ copied?: number; failed?: number; error?: string }>(`/api/tasks/${task.id}/attachments/from-chat`, { chat_id: chatId, ids: files }) : Promise.resolve(null),
              postJson(`/api/tasks/${task.id}/comments`, { body: `Made from a chat message: ${link}` }),
            ]);
            if (copied && (!copied.ok || copied.data?.failed)) toast("The task was made, but some of the message's files couldn't be copied to it", "error");
            refreshTaskCards([task.number]);
          })();
        },
      });
    },
    [chatId, composer, toast]
  );
}
