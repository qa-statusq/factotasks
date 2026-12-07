"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { useCachedFetch } from "@/lib/client-cache";
import { deleteJson, postJson } from "@/lib/http";
import { useSession } from "@/components/providers/session-provider";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { Sheet } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { PeoplePicker } from "@/components/ui/people-picker";
import { Segmented } from "@/components/ui/segmented";
import { Spinner } from "@/components/ui/misc";
import { chatIsMuted, mutedNow, loadDetails, refreshList, useChatStore } from "@/lib/chat/client";
import { chatTitle, CHAT_LIMITS, type ChatNotify } from "@/lib/chat/types";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar, personName } from "@/components/chat/chat-ui";

const MUTES: { label: string; ms: number | null }[] = [
  { label: "1 hour", ms: 3_600_000 },
  { label: "8 hours", ms: 8 * 3_600_000 },
  { label: "1 week", ms: 7 * 86_400_000 },
  { label: "Until I turn it back on", ms: null },
];

/** Members and settings of one chat. */
export function ChatDetails({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  const router = useRouter();
  const { me } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const details = useChatStore((s) => s.details[chatId]);
  const summary = useChatStore((s) => s.list?.find((c) => c.id === chatId) ?? null);
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState<string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);

  const chat = summary ?? details?.chat ?? null;
  const members = useMemo(() => details?.members ?? [], [details]);
  const myRole = members.find((m) => m.id === me?.id)?.role ?? chat?.role ?? "member";
  const isGroup = chat?.kind === "group";
  const manage = isGroup && (myRole === "owner" || myRole === "admin");
  const memberIds = useMemo(() => new Set(members.map((m) => m.id)), [members]);
  const addable = useMemo(() => (usersData?.users ?? []).filter((u) => u.is_active && !memberIds.has(u.id)), [usersData, memberIds]);

  const run = async (key: string, fn: () => Promise<{ ok: boolean; data: { error?: string } | null }>, done?: string) => {
    setBusy(key);
    const r = await fn();
    setBusy(null);
    if (!r.ok) {
      toast(r.data?.error || "Couldn't save — try again", "error");
      return false;
    }
    if (done) toast(done, "success");
    await Promise.all([refreshList(), loadDetails(chatId)]);
    return true;
  };
  const patch = (key: string, body: Record<string, unknown>, done?: string) => run(key, () => postJson(`/api/chats/${chatId}`, body, "PATCH"), done);

  if (!chat) {
    return (
      <Sheet title="Chat details" onClose={onClose}>
        <div className="flex justify-center py-10 text-ink-subtle">
          <Spinner />
        </div>
      </Sheet>
    );
  }

  const title = chatTitle(chat, me?.id);
  const muted = chatIsMuted(chat);

  const leave = async () => {
    const ok = await confirm({
      title: isGroup ? `Leave ${title}?` : `Hide your chat with ${title}?`,
      message: isGroup ? "You'll stop getting its messages. Someone in the group can add you back." : "It comes back when either of you sends a message.",
      confirmLabel: isGroup ? "Leave group" : "Hide chat",
      tone: "danger",
    });
    if (!ok) return;
    const r = await (isGroup ? deleteJson(`/api/chats/${chatId}`) : postJson(`/api/chats/${chatId}`, { hidden: true }, "PATCH"));
    if (!r.ok) return toast(r.data?.error || "Couldn't do that — try again", "error");
    await refreshList();
    onClose();
    router.push("/chat");
  };

  return (
    <Sheet title="Chat details" onClose={onClose}>
      <div className="flex flex-col gap-6">
        <div className="flex items-center gap-3">
          <ChatAvatar chat={chat} size={52} />
          <div className="min-w-0 flex-1">
            {renaming !== null ? (
              <form
                className="flex items-center gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const t = renaming.trim();
                  if (!t || t === chat.title) return setRenaming(null);
                  if (await patch("title", { title: t })) setRenaming(null);
                }}
              >
                <Input autoFocus value={renaming} maxLength={CHAT_LIMITS.title} onChange={(e) => setRenaming(e.target.value)} aria-label="Group name" />
                <Button size="sm" type="submit" disabled={busy === "title"}>
                  Save
                </Button>
              </form>
            ) : (
              <>
                <p className="truncate text-[17px] font-semibold text-ink">{title}</p>
                <p className="text-[12.5px] text-ink-muted">
                  {chat.kind === "dm" ? chat.other?.title || "Direct message" : chat.kind === "app" ? "App group — the app's members, kept in step with the app" : `Group · ${members.length || chat.member_count} members`}
                </p>
                {manage && (
                  <button type="button" onClick={() => setRenaming(chat.title ?? "")} className="mt-1 text-[12.5px] font-semibold text-ink underline underline-offset-2">
                    Rename
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <section className="flex flex-col gap-2.5">
          <h3 className="text-[12.5px] font-semibold text-ink-muted">Notifications</h3>
          <Segmented
            value={chat.notify}
            onChange={(v: ChatNotify) => void patch("notify", { notify: v })}
            options={[
              { value: "all", label: "All messages" },
              { value: "mentions", label: "Mentions" },
              { value: "none", label: "Off" },
            ]}
            size="sm"
            aria-label="Notify me about"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {chat.muted_until && mutedNow(chat) ? (
              <>
                <span className="text-[12.5px] text-ink-muted">Muted until {new Date(chat.muted_until).getFullYear() > 2100 ? "you turn it back on" : new Date(chat.muted_until).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}</span>
                <Button size="sm" variant="secondary" onClick={() => void patch("mute", { muted_until: null })} disabled={busy === "mute"}>
                  Unmute
                </Button>
              </>
            ) : (
              <>
                <span className="text-[12.5px] text-ink-muted">Mute for</span>
                {MUTES.map((m) => (
                  <button
                    key={m.label}
                    type="button"
                    disabled={busy === "mute"}
                    onClick={() => void patch("mute", { muted_until: new Date(m.ms === null ? Date.UTC(2999, 0, 1) : Date.now() + m.ms).toISOString() })}
                    className="h-7 rounded-full px-2.5 text-[12px] font-medium text-ink-muted ring-1 ring-inset ring-line hover:text-ink"
                  >
                    {m.label}
                  </button>
                ))}
              </>
            )}
          </div>
          {muted && <p className="text-[12px] text-ink-subtle">Muted chats don&apos;t count in the badge — unless someone mentions you.</p>}
        </section>

        <section className="flex items-center justify-between gap-3">
          <span className="text-[13.5px] text-ink">Pin to the top of the list</span>
          <Button size="sm" variant="secondary" onClick={() => void patch("pin", { pinned: !chat.pinned_at })} disabled={busy === "pin"}>
            {chat.pinned_at ? "Unpin" : "Pin"}
          </Button>
        </section>

        {chat.kind !== "dm" && (
          <section className="flex flex-col gap-2">
            <h3 className="text-[12.5px] font-semibold text-ink-muted">Members{members.length ? ` · ${members.length}` : ""}</h3>
            {manage && (
              <div className="flex items-start gap-2">
                <PeoplePicker users={addable} value={adding} onChange={setAdding} placeholder="Add people…" max={Math.max(1, CHAT_LIMITS.groupMembers - members.length)} className="min-w-0 flex-1" />
                <Button
                  size="sm"
                  className="mt-1"
                  disabled={!adding.length || busy === "add"}
                  onClick={async () => {
                    if (await run("add", () => postJson(`/api/chats/${chatId}/members`, { user_ids: adding }), adding.length === 1 ? "Added" : `Added ${adding.length} people`)) setAdding([]);
                  }}
                >
                  Add
                </Button>
              </div>
            )}
            {!details ? (
              <div className="flex justify-center py-4 text-ink-subtle">
                <Spinner />
              </div>
            ) : (
              <ul className="-mx-2 flex flex-col">
                {members.map((m) => {
                  const canRemove = manage && m.id !== me?.id && m.role !== "owner" && (m.role !== "admin" || myRole === "owner");
                  const canRole = isGroup && myRole === "owner" && m.id !== me?.id;
                  return (
                    <li key={m.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-canvas">
                      <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold uppercase text-white", !m.is_active && "opacity-45 grayscale")} style={{ backgroundColor: m.color }}>
                        {(m.first_name?.[0] ?? "") + (m.last_name?.[0] ?? "")}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium text-ink">
                          {personName(m)}
                          {m.id === me?.id && <span className="text-ink-subtle"> (you)</span>}
                        </span>
                        {m.title && <span className="block truncate text-[12px] text-ink-muted">{m.title}</span>}
                      </span>
                      {m.role !== "member" && <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-semibold capitalize text-ink-muted ring-1 ring-line">{m.role}</span>}
                      {canRole && m.role !== "owner" && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void run(`role-${m.id}`, () => postJson(`/api/chats/${chatId}/members`, { user_id: m.id, role: m.role === "admin" ? "member" : "admin" }, "PATCH"))}
                          className="text-[12px] font-semibold text-ink-muted underline underline-offset-2 hover:text-ink"
                        >
                          {m.role === "admin" ? "Remove admin" : "Make admin"}
                        </button>
                      )}
                      {canRemove && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={async () => {
                            if (!(await confirm({ title: `Remove ${personName(m)}?`, message: "They'll stop getting this group's messages.", confirmLabel: "Remove", tone: "danger" }))) return;
                            void run(`rm-${m.id}`, () => deleteJson(`/api/chats/${chatId}/members?user=${m.id}`));
                          }}
                          className="text-[12px] font-semibold text-red-600 underline underline-offset-2"
                        >
                          Remove
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        <section className="border-t border-line pt-4">
          {chat.kind === "app" ? (
            <p className="text-[12.5px] text-ink-muted">People join and leave this group when they&apos;re added to or removed from the app.</p>
          ) : (
            <Button variant="danger" onClick={() => void leave()}>
              {isGroup ? "Leave group" : "Hide chat"}
            </Button>
          )}
          <p className="mt-3 text-[12px] text-ink-subtle">Messages and files are kept for 3 months, then removed.</p>
        </section>
      </div>
    </Sheet>
  );
}
