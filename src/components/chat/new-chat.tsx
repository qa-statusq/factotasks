"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { Sheet } from "@/components/ui/sheet";
import { closeForNavigation } from "@/components/ui/use-modal-chrome";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { PeoplePicker } from "@/components/ui/people-picker";
import { Segmented } from "@/components/ui/segmented";
import { Spinner } from "@/components/ui/misc";
import { IconSearch } from "@/components/ui/icons";
import { refreshList, useChatStore } from "@/lib/chat/client";
import { CHAT_LIMITS } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";

type TeamUser = UserBrief & { title?: string | null };

/** Start a chat: one person (opens your chat with them), or a new group (name + people). */
/** `onOpened`: the chat goes there (the quick chat dock) instead of opening the Chat page. */
export function NewChat({ onClose, onOpened }: { onClose: () => void; onOpened?: (chatId: string) => void }) {
  const router = useRouter();
  const { me } = useSession();
  const { data } = useCachedFetch<{ users: TeamUser[] }>("/api/users");
  const people = useMemo(() => (data?.users ?? []).filter((u) => u.is_active && u.id !== me?.id), [data, me?.id]);
  const [mode, setMode] = useState<"dm" | "group">("dm");
  const [q, setQ] = useState("");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // "Person" offers only people I have no chat with yet: the rest are already in my chat list.
  // A search still finds them (under "Already in your chats", opening the chat), so a name never dead-ends.
  const list = useChatStore((s) => s.list);
  useEffect(() => {
    if (!list) void refreshList();
  }, [list]);
  const dmWith = useMemo(() => new Map((list ?? []).filter((c) => c.kind === "dm" && c.other).map((c) => [c.other!.id, c.id])), [list]);
  const { fresh, existing } = useMemo(() => {
    const n = q.trim().toLowerCase();
    const hit = n ? people.filter((u) => `${u.name} ${u.title ?? ""} ${u.department}`.toLowerCase().includes(n)) : people;
    return { fresh: hit.filter((u) => !dmWith.has(u.id)), existing: n ? hit.filter((u) => dmWith.has(u.id)) : [] };
  }, [people, q, dmWith]);
  const goTo = (chatId: string) => {
    if (onOpened) {
      onClose();
      onOpened(chatId);
      return;
    }
    closeForNavigation();
    onClose();
    router.push(`/chat/${chatId}`);
  };

  const open = async (body: Record<string, unknown>, key: string) => {
    setBusy(key);
    setError(null);
    const r = await postJson<{ id?: string; error?: string }>("/api/chats", body);
    if (!r.ok || !r.data?.id) {
      setBusy(null);
      setError(r.data?.error || "Couldn't start the chat — try again");
      return;
    }
    void refreshList();
    goTo(r.data.id);
  };

  const createGroup = () => {
    const t = title.trim();
    if (!t) return setError("Give the group a name");
    if (!members.length) return setError("Add at least one person");
    void open({ kind: "group", title: t, member_ids: members }, "group");
  };

  return (
    <Sheet
      title="New chat"
      description={mode === "dm" ? "People you haven't chatted with yet." : "Anyone can make a group; you'll be its owner."}
      onClose={onClose}
      footer={
        mode === "group" ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={createGroup} disabled={busy !== null}>
              {busy === "group" ? "Creating…" : "Create group"}
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <Segmented
          value={mode}
          onChange={(v) => {
            setMode(v);
            setError(null);
          }}
          options={[
            { value: "dm", label: "Person" },
            { value: "group", label: "Group" },
          ]}
          aria-label="Chat type"
        />
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-700">{error}</p>}
        {mode === "dm" ? (
          <>
            <label className="flex h-10 items-center gap-2 rounded-lg border border-line bg-surface px-3 text-ink-subtle transition-[border-color,box-shadow] duration-150 focus-within:border-ink/25 focus-within:ring-[3px] focus-within:ring-ink/10">
              <IconSearch size={15} />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" aria-label="Search people" className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-subtle" />
            </label>
            {!data || !list ? (
              <div className="flex justify-center py-8 text-ink-subtle">
                <Spinner />
              </div>
            ) : !fresh.length && !existing.length ? (
              <p className="py-6 text-center text-[13px] text-ink-muted">{q.trim() ? "No one by that name." : "You already have a chat with everyone on the team."}</p>
            ) : (
              <ul className="-mx-2 flex flex-col">
                {[...fresh, ...existing].map((u, i) => (
                  <li key={u.id}>
                    {i === fresh.length && <p className="px-2 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">Already in your chats</p>}
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => (dmWith.has(u.id) ? goTo(dmWith.get(u.id)!) : void open({ kind: "dm", user_id: u.id }, u.id))}
                      className={cn("flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-canvas disabled:opacity-60")}
                    >
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[12px] font-semibold uppercase text-white" style={{ backgroundColor: u.color }}>
                        {(u.first_name?.[0] ?? u.name[0] ?? "?") + (u.last_name?.[0] ?? "")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-medium text-ink">{u.name}</span>
                        <span className="block truncate text-[12px] text-ink-muted">{u.title || u.department}</span>
                      </span>
                      {busy === u.id && <Spinner />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <Field label="Group name">
              <Input autoFocus value={title} maxLength={CHAT_LIMITS.title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Android release crew" />
            </Field>
            <Field label="People" hint={`${members.length} selected · up to ${CHAT_LIMITS.groupMembers - 1}`}>
              <PeoplePicker users={people} value={members} onChange={setMembers} placeholder="Add people…" max={CHAT_LIMITS.groupMembers - 1} />
            </Field>
          </>
        )}
      </div>
    </Sheet>
  );
}
