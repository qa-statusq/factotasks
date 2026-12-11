"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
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
import { Switch } from "@/components/ui/switch";
import { closeForNavigation } from "@/components/ui/use-modal-chrome";
import { chatIsMuted, mutedNow, loadDetails, refreshList, updateChatSettings, useChatStore } from "@/lib/chat/client";
import { chatTitle, CHAT_LIMITS, type ChatMember, type ChatMessage, type ChatNotify } from "@/lib/chat/types";
import { fmtBytes } from "@/lib/format";
import { IconApps, IconBell, IconBellOff, IconCalendar, IconEdit, IconFile, IconLogout, IconPin, IconUsers } from "@/components/ui/icons";
import type { UserBrief } from "@/lib/types";
import { ChatAvatar, lastSeenText, listTime, personName, whenText } from "@/components/chat/chat-ui";

const MUTES: { label: string; short: string; ms: number | null }[] = [
  { label: "1 hour", short: "1 h", ms: 3_600_000 },
  { label: "8 hours", short: "8 h", ms: 8 * 3_600_000 },
  { label: "1 week", short: "1 week", ms: 7 * 86_400_000 },
  { label: "Until I turn it back on", short: "Always", ms: null },
];

const card = "overflow-hidden rounded-2xl border border-line bg-surface";
const row = "flex items-center gap-3 px-3.5 py-3";
const rowIcon = "grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-canvas text-ink-muted";

function mutedLabel(until: string): string {
  if (new Date(until).getFullYear() > 2100) return "Muted until you turn it back on";
  return `Muted until ${new Date(until).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}`;
}

/** Members and settings of one chat. Settings change at once (saved behind it). */
export function ChatDetails({ chatId, onClose, onJump }: { chatId: string; onClose: () => void; onJump: (seq: number) => void }) {
  const router = useRouter();
  const { me } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const details = useChatStore((s) => s.details[chatId]);
  const summary = useChatStore((s) => s.list?.find((c) => c.id === chatId) ?? null);
  const presence = useChatStore((s) => s.presence);
  const { data: usersData } = useCachedFetch<{ users: UserBrief[] }>("/api/users");
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState<string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);

  const chat = summary ?? details?.chat ?? null;
  // Removed people leave the list at once; they come back only if the server refuses.
  const [removed, setRemoved] = useState<Set<string>>(() => new Set());
  const members = useMemo(() => (details?.members ?? []).filter((m) => !removed.has(m.id)), [details, removed]);
  const myRole = members.find((m) => m.id === me?.id)?.role ?? chat?.role ?? "member";
  const isGroup = chat?.kind === "group";
  const manage = isGroup && (myRole === "owner" || myRole === "admin");
  const memberIds = useMemo(() => new Set(members.map((m) => m.id)), [members]);
  const addable = useMemo(() => (usersData?.users ?? []).filter((u) => u.is_active && !memberIds.has(u.id)), [usersData, memberIds]);
  const extras = details?.extras;

  // Members and the name: these need the server's answer (who really got added), so they wait for it.
  const run = async (key: string, fn: () => Promise<{ ok: boolean; data: { error?: string } | null }>, done?: string) => {
    setBusy(key);
    const r = await fn();
    if (!r.ok) {
      setBusy(null);
      toast(r.data?.error || "Couldn't save — try again", "error");
      return false;
    }
    if (done) toast(done, "success");
    await loadDetails(chatId);
    setBusy(null);
    void refreshList();
    return true;
  };
  // My own settings: instant.
  const setting = (p: Parameters<typeof updateChatSettings>[1]) =>
    void updateChatSettings(chatId, p).then((r) => {
      if (!r.ok) toast(r.error, "error");
    });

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
  const mutedTimed = !!chat.muted_until && mutedNow(chat);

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
    closeForNavigation();
    onClose();
    router.push("/chat");
  };

  const subtitle = chat.kind === "dm" ? chat.other?.title || "Direct message" : chat.kind === "app" ? "App group · kept in step with the app's members" : `Group · ${members.length || chat.member_count} members`;

  return (
    <Sheet title="Chat details" onClose={onClose}>
      <div className="flex flex-col gap-5">
        <div className="flex flex-col items-center gap-2 pt-1 text-center">
          <ChatAvatar chat={chat} size={64} />
          {renaming !== null ? (
            <form
              className="flex w-full max-w-sm items-center gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                const t = renaming.trim();
                if (!t || t === chat.title) return setRenaming(null);
                if (await run("title", () => postJson(`/api/chats/${chatId}`, { title: t }, "PATCH"))) setRenaming(null);
              }}
            >
              <Input autoFocus value={renaming} maxLength={CHAT_LIMITS.title} onChange={(e) => setRenaming(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setRenaming(null))} aria-label="Group name" />
              <Button size="sm" type="submit" disabled={busy === "title"}>
                Save
              </Button>
            </form>
          ) : (
            <div className="flex max-w-full items-center gap-1.5">
              <p className="truncate text-[18px] font-semibold text-ink">{title}</p>
              {manage && (
                <button type="button" onClick={() => setRenaming(chat.title ?? "")} className="tap grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-subtle hover:bg-canvas hover:text-ink" aria-label="Rename the group" title="Rename">
                  <IconEdit size={14} />
                </button>
              )}
            </div>
          )}
          <p className="-mt-1 text-[12.5px] text-ink-muted">{subtitle}</p>
          {(extras?.app || extras?.meeting) && (
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              {extras.app && (
                <Link href={`/apps/${extras.app.id}`} onClick={() => closeForNavigation()} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink hover:bg-canvas">
                  <IconApps size={14} /> Open {extras.app.name}
                </Link>
              )}
              {extras.meeting && (
                <Link href={`/meetings/${extras.meeting.id}`} onClick={() => closeForNavigation()} className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink hover:bg-canvas">
                  <IconCalendar size={14} /> Open the meeting
                </Link>
              )}
            </div>
          )}
        </div>

        <section className={card} aria-label="Notifications">
          <div className={cn(row, "flex-wrap")}>
            <span className={rowIcon}>
              <IconBell size={16} />
            </span>
            <span className="min-w-0 flex-1 text-[13.5px] font-medium text-ink">Notify me about</span>
            <Segmented
              value={chat.notify}
              onChange={(v: ChatNotify) => setting({ notify: v })}
              options={[
                { value: "all", label: "All" },
                { value: "mentions", label: "Mentions" },
                { value: "none", label: "Off" },
              ]}
              size="sm"
              aria-label="Notify me about"
            />
          </div>
          <div className={cn(row, "flex-wrap border-t border-line")}>
            <span className={rowIcon}>
              <IconBellOff size={16} />
            </span>
            {mutedTimed ? (
              <>
                <span className="min-w-0 flex-1 text-[13.5px] font-medium text-ink">{mutedLabel(chat.muted_until!)}</span>
                <Button size="sm" variant="secondary" onClick={() => setting({ muted_until: null })}>
                  Unmute
                </Button>
              </>
            ) : (
              <>
                <span className="min-w-0 flex-1 text-[13.5px] font-medium text-ink">Mute</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Mute for">
                  {MUTES.map((m) => (
                    <button
                      key={m.label}
                      type="button"
                      title={m.label}
                      onClick={() => setting({ muted_until: new Date(m.ms === null ? Date.UTC(2999, 0, 1) : Date.now() + m.ms).toISOString() })}
                      className="h-7 rounded-full bg-canvas px-2.5 text-[12px] font-medium text-ink-muted ring-1 ring-inset ring-line transition-colors hover:bg-surface hover:text-ink active:scale-[0.97]"
                    >
                      {m.short}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <div className={cn(row, "border-t border-line")}>
            <span className={rowIcon}>
              <IconPin size={16} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-medium text-ink">Pin to the top</span>
              <span className="block text-[12px] text-ink-muted">Always first in your chat list</span>
            </span>
            <Switch checked={!!chat.pinned_at} onChange={(v) => setting({ pinned: v })} label="Pin to the top" hideLabel />
          </div>
          {muted && <p className="border-t border-line bg-canvas/60 px-3.5 py-2 text-[12px] text-ink-muted">Muted chats don&apos;t count in the badge — unless someone mentions you.</p>}
        </section>

        {chat.kind !== "dm" && (
          <section className={card} aria-label="Members">
            <div className="flex items-center gap-2 px-3.5 pb-1 pt-3">
              <IconUsers size={15} className="text-ink-muted" />
              <h3 className="text-[13px] font-semibold text-ink">Members{members.length ? <span className="font-normal text-ink-muted"> · {members.length}</span> : null}</h3>
            </div>
            {manage && (
              <div className="flex items-start gap-2 px-3.5 py-2">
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
              <div className="flex justify-center py-5 text-ink-subtle">
                <Spinner />
              </div>
            ) : (
              <ul className="flex max-h-[360px] flex-col overflow-y-auto px-1.5 pb-1.5">
                {members.map((m) => {
                  const canRemove = manage && m.id !== me?.id && m.role !== "owner" && (m.role !== "admin" || myRole === "owner");
                  const canRole = isGroup && myRole === "owner" && m.id !== me?.id;
                  return (
                    <li key={m.id} className="group/m flex items-center gap-3 rounded-xl px-2 py-1.5 hover:bg-canvas">
                      <span className={cn("relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-[11.5px] font-semibold uppercase text-white", !m.is_active && "opacity-45 grayscale")} style={{ backgroundColor: m.color }}>
                        {(m.first_name?.[0] ?? "") + (m.last_name?.[0] ?? "")}
                        {presence[m.id] && m.id !== me?.id && <span className={cn("absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-surface", presence[m.id] === "online" ? "bg-emerald-500" : "bg-amber-400")} title={presence[m.id] === "online" ? "Online" : "Away"} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium text-ink">
                          {personName(m)}
                          {m.id === me?.id && <span className="text-ink-subtle"> (you)</span>}
                        </span>
                        {(m.title || m.id !== me?.id) && (
                          <span className="block truncate text-[12px] text-ink-muted">
                            {[m.title, m.id === me?.id ? "" : presence[m.id] === "online" ? "Online" : presence[m.id] === "away" ? ["Away", lastSeenText(m.last_seen_at)].filter(Boolean).join(", ") : lastSeenText(m.last_seen_at) || "Not seen yet"].filter(Boolean).join(" · ")}
                          </span>
                        )}
                      </span>
                      {m.role !== "member" && <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-semibold capitalize text-ink-muted ring-1 ring-line">{m.role}</span>}
                      {canRole && m.role !== "owner" && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void run(`role-${m.id}`, () => postJson(`/api/chats/${chatId}/members`, { user_id: m.id, role: m.role === "admin" ? "member" : "admin" }, "PATCH"))}
                          className="rounded-md px-1.5 py-1 text-[12px] font-semibold text-ink-muted hover:bg-surface hover:text-ink"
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
                            setRemoved((prev) => new Set(prev).add(m.id));
                            void (async () => {
                              const r = await deleteJson<{ error?: string }>(`/api/chats/${chatId}/members?user=${m.id}`);
                              if (!r.ok) toast(r.data?.error || "Couldn't remove — try again", "error");
                              else await loadDetails(chatId);
                              setRemoved((prev) => {
                                const n = new Set(prev);
                                n.delete(m.id);
                                return n;
                              });
                              void refreshList();
                            })();
                          }}
                          className="rounded-md px-1.5 py-1 text-[12px] font-semibold text-red-600 hover:bg-red-50"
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

        <Shared
          chatId={chatId}
          members={members}
          meId={me?.id ?? null}
          onJump={(seq, parent, also) => {
            // A thread-only reply never shows in the chat's list: open its thread instead (as search does).
            if (parent && !also) {
              closeForNavigation();
              onClose();
              router.replace(`/chat/${chatId}?thread=${parent}`, { scroll: false });
              return;
            }
            onClose();
            onJump(seq);
          }}
        />

        <section className="flex flex-col items-start gap-2">
          {chat.kind === "app" ? (
            <p className="text-[12.5px] text-ink-muted">People join and leave this group when they&apos;re added to or removed from the app.</p>
          ) : (
            <button type="button" onClick={() => void leave()} className="inline-flex h-9 items-center gap-2 rounded-lg px-2 text-[13.5px] font-semibold text-red-600 hover:bg-red-50">
              <IconLogout size={16} /> {isGroup ? "Leave group" : "Hide chat"}
            </button>
          )}
          <p className="text-[12px] text-ink-subtle">Messages and files are kept for 3 months, then removed.</p>
        </section>
      </div>
    </Sheet>
  );
}

type SharedFile = { id: string; file_name: string; mime: string; size_bytes: number; created_at: string; uploaded_by: string | null; seq: number | null; parent_id?: string | null; also_in_chat?: boolean };
type SharedLink = { url: string; seq: number; sender_id: string | null; created_at: string; parent_id?: string | null; also_in_chat?: boolean };

type SharedKind = "pinned" | "files" | "links";
type SharedData = { pinned?: ChatMessage[]; files?: SharedFile[]; links?: SharedLink[] };
/** What each tab last showed, per chat: switching tabs (or reopening the panel) shows it at once, refreshed behind. */
const sharedCache = new Map<string, SharedData>();

/** Pinned messages, files and links shared in the chat; a pick jumps to the message. */
function Shared({ chatId, members, meId, onJump }: { chatId: string; members: ChatMember[]; meId: string | null; onJump: (seq: number, parent: string | null, also: boolean) => void }) {
  const [tab, setTab] = useState<SharedKind>("pinned");
  const [, bump] = useState(0);
  const [failed, setFailed] = useState<Partial<Record<SharedKind, boolean>>>({});
  const pinnedKey = useChatStore((s) => (s.threads[chatId]?.messages ?? []).filter((m) => m.pinned_at).map((m) => m.id).join(","));
  // All three load together when the panel opens (so a tab switch never waits), pinned again when pins change.
  useEffect(() => {
    let live = true;
    const load = async (kind: SharedKind) => {
      try {
        const res = await fetch(`/api/chats/${chatId}/shared?kind=${kind}`, { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as SharedData;
        sharedCache.set(`${chatId}:${kind}`, body);
        if (live) {
          setFailed((f) => ({ ...f, [kind]: false }));
          bump((n) => n + 1);
        }
      } catch {
        if (live && !sharedCache.has(`${chatId}:${kind}`)) setFailed((f) => ({ ...f, [kind]: true }));
      }
    };
    void Promise.all((["pinned", "files", "links"] as const).map(load));
    return () => {
      live = false;
    };
  }, [chatId]);
  const firstPins = useRef(pinnedKey);
  useEffect(() => {
    if (pinnedKey === firstPins.current) return; // the first load above has it
    firstPins.current = pinnedKey;
    let live = true;
    void fetch(`/api/chats/${chatId}/shared?kind=pinned`, { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<SharedData>) : null))
      .then((body) => {
        if (body) sharedCache.set(`${chatId}:pinned`, body);
        if (live && body) bump((n) => n + 1);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [chatId, pinnedKey]);
  const get = (k: SharedKind) => sharedCache.get(`${chatId}:${k}`);
  const count = (k: SharedKind) => {
    const d = get(k);
    const n = k === "pinned" ? d?.pinned?.length : k === "files" ? d?.files?.length : d?.links?.length;
    return n ? ` ${n}` : "";
  };
  const data = get(tab);
  const ready = data ? { tab, ...data } : failed[tab] ? { tab, error: true as const } : null;
  const name = (id: string | null) => (id === meId ? "You" : members.find((m) => m.id === id) ? personName(members.find((m) => m.id === id)) : "Former member");
  const empty = <p className="py-4 text-center text-[12.5px] text-ink-muted">{tab === "pinned" ? "No pinned messages. Pin one from its menu." : tab === "files" ? "No files shared yet." : "No links shared yet."}</p>;
  return (
    <section className={cn(card, "flex flex-col gap-2 p-3")} aria-label="Shared in this chat">
      <Segmented
        value={tab}
        onChange={(v: SharedKind) => setTab(v)}
        options={[
          { value: "pinned", label: `Pinned${count("pinned")}` },
          { value: "files", label: `Files${count("files")}` },
          { value: "links", label: `Links${count("links")}` },
        ]}
        size="sm"
        className="w-full [&>button]:flex-1"
        aria-label="Shared in this chat"
      />
      {!ready ? (
        <div className="flex justify-center py-4 text-ink-subtle">
          <Spinner />
        </div>
      ) : "error" in ready ? (
        <p className="py-4 text-center text-[12.5px] text-ink-muted">Couldn&apos;t load — try again.</p>
      ) : tab === "pinned" ? (
        !ready.pinned?.length ? (
          empty
        ) : (
          <ul className="-mx-2 flex flex-col">
            {ready.pinned.map((m) => (
              <li key={m.id}>
                <button type="button" onClick={() => onJump(m.seq, m.parent_id ?? null, !!m.also_in_chat)} className="flex w-full gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-canvas">
                  <IconPin size={14} className="mt-0.5 shrink-0 text-amber-600" />
                  <span className="min-w-0">
                    <span className="block text-[12px] text-ink-subtle">
                      <span className="font-semibold text-ink">{name(m.sender_id)}</span> · {whenText(m.created_at)}
                    </span>
                    <span className="line-clamp-2 text-[13px] text-ink">{m.body || (m.attachments.length ? `${m.attachments.length} file${m.attachments.length === 1 ? "" : "s"}` : "")}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : tab === "files" ? (
        !ready.files?.length ? (
          empty
        ) : (
          <ul className="-mx-2 flex flex-col">
            {ready.files.map((f) => (
              <li key={f.id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-canvas">
                <span className="grid h-9 w-8 shrink-0 place-items-center rounded-md bg-canvas text-ink-subtle ring-1 ring-line">
                  <IconFile size={14} />
                </span>
                <a href={`/api/chats/${chatId}/attachments/${f.id}`} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium text-ink">{f.file_name}</span>
                  <span className="block text-[11.5px] text-ink-subtle">
                    {fmtBytes(f.size_bytes)} · {name(f.uploaded_by)} · {listTime(f.created_at)}
                  </span>
                </a>
                {f.seq && (
                  <button type="button" onClick={() => onJump(f.seq!, f.parent_id ?? null, !!f.also_in_chat)} className="shrink-0 text-[12px] font-semibold text-ink-muted underline underline-offset-2 hover:text-ink">
                    Show
                  </button>
                )}
              </li>
            ))}
          </ul>
        )
      ) : !ready.links?.length ? (
        empty
      ) : (
        <ul className="-mx-2 flex flex-col">
          {ready.links.map((l, i) => (
            <li key={`${l.seq}-${i}`} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-canvas">
              <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-brand-700">{l.url.replace(/^https?:\/\//, "")}</span>
                <span className="block text-[11.5px] text-ink-subtle">
                  {name(l.sender_id)} · {listTime(l.created_at)}
                </span>
              </a>
              <button type="button" onClick={() => onJump(l.seq, l.parent_id ?? null, !!l.also_in_chat)} className="shrink-0 text-[12px] font-semibold text-ink-muted underline underline-offset-2 hover:text-ink">
                Show
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
