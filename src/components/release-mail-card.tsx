"use client";

import { useMemo, useState } from "react";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { Spinner } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { IconX } from "@/components/ui/icons";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import type { UserBrief } from "@/lib/types";

type Conf = { to: string[]; on: boolean; ready: boolean; from: string | null; schema: boolean };
const TEST_TO_KEY = "ft-release-test-to";
const isEmail = (s: string) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i.test(s.trim());

/**
 * Settings → Release emails: who gets the email when a version of this app is released.
 * One plain list of email addresses (a team member's name is shown beside their address). Adding and
 * removing change the list as saved on the server (add / remove), never a stale copy of it; a removal
 * is confirmed first. A failed save puts the list back.
 */
export function ReleaseMailCard({ appId, users }: { appId: string; users: UserBrief[] }) {
  const key = `/api/apps/${appId}/release-mail`;
  const { toast } = useToast();
  const { confirm } = useDialog();
  const { data, loading } = useCachedFetch<Conf>(key);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<null | "save" | "test">(null);
  // Where test emails go (remembered on this browser; empty = the signed-in admin's own address).
  const [testTo, setTestTo] = useState(() => {
    try {
      return typeof window === "undefined" ? "" : (localStorage.getItem(TEST_TO_KEY) ?? "");
    } catch {
      return "";
    }
  });
  const to = useMemo(() => data?.to ?? [], [data]);
  const byEmail = useMemo(() => new Map(users.map((u) => [u.email.toLowerCase(), u])), [users]);
  const nameOf = (e: string) => {
    const u = byEmail.get(e);
    return u ? [u.first_name, u.last_name].filter(Boolean).join(" ") || null : null;
  };

  /** on: the switch. add / remove: one change to the saved list (shown at once, put back if refused). */
  async function save(patch: { on?: boolean; add?: string[]; remove?: string }) {
    if (!data) return false;
    const before = data;
    const shown = patch.add || patch.remove ? [...new Set([...before.to, ...(patch.add ?? [])])].filter((x) => x !== patch.remove) : before.to;
    mutate(key, { ...data, ...(patch.on !== undefined ? { on: patch.on } : {}), to: shown });
    setBusy("save");
    const { ok, data: res } = await postJson<{ error?: string; to?: string[]; on?: boolean }>(key, patch, "PUT");
    setBusy(null);
    if (!ok) {
      mutate(key, before);
      toast(res?.error || "Couldn't save the release list", "error");
      return false;
    }
    mutate(key, { ...before, to: res?.to ?? before.to, on: res?.on ?? before.on });
    return true;
  }

  async function addTyped() {
    // Pasted lists work too: "a@x.com, b@y.com" or one per line, with or without "Name <a@x.com>".
    const parts = [...new Set(draft.split(/[\s,;]+/).map((s) => s.trim().replace(/^<|>$/g, "").toLowerCase()).filter((p) => p.includes("@")))];
    if (!parts.length) return toast("Type an email address", "error");
    const bad = parts.find((p) => !isEmail(p));
    if (bad) return toast(`“${bad}” isn't a valid email address`, "error");
    const fresh = parts.filter((p) => !to.includes(p));
    if (!fresh.length) {
      setDraft("");
      return toast(parts.length === 1 ? "Already on the list" : "All of them are already on the list");
    }
    if (await save({ add: fresh })) {
      setDraft("");
      toast(fresh.length === 1 ? `Added ${fresh[0]}` : `Added ${fresh.length} addresses`);
    }
  }

  async function removeOne(e: string) {
    if (!(await confirm({ title: "Remove from the release list?", message: `${e} won't get release emails for this app any more.`, confirmLabel: "Remove", tone: "danger" }))) return;
    if (await save({ remove: e })) toast(`Removed ${e}`);
  }

  async function test() {
    const addr = testTo.trim();
    if (addr && !isEmail(addr)) return toast(`“${addr}” isn't a valid email address`, "error");
    try {
      localStorage.setItem(TEST_TO_KEY, addr);
    } catch {}
    setBusy("test");
    const { ok, data: res } = await postJson<{ error?: string; to?: string }>(key, addr ? { to: addr } : {});
    setBusy(null);
    if (ok) toast(`Test email sent to ${res?.to}`);
    else toast(res?.error || "Couldn't send the test email", "error");
  }

  return (
    <Card className="lg:col-span-2">
      <CardHeader className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>Release emails</CardTitle>
          <p className="mt-0.5 text-[12.5px] text-ink-muted">When a version is released, these people get an email with the release time, what&apos;s new and every task in it.</p>
        </div>
        {busy === "save" && <Spinner />}
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {loading && !data ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : !data?.schema ? (
          <p className="rounded-lg bg-canvas/70 px-3 py-2 text-[12.5px] text-ink-muted">Release emails need the latest database update (migration 062).</p>
        ) : (
          <>
            {!data.ready && (
              <p className="rounded-lg bg-canvas/70 px-3 py-2 text-[12.5px] text-ink-muted">Sending isn&apos;t connected yet. You can set up the list now; emails start once the sending account is connected.</p>
            )}
            <Switch checked={data.on} onChange={(v) => void save({ on: v })} label="Send automatically" description={data.from ? `From ${data.from}, the moment a version is marked released.` : "The moment a version is marked released."} />

            <div className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[13px] font-medium text-ink">
                  Recipients{to.length > 0 && <span className="ml-1.5 font-normal text-ink-subtle">{to.length}</span>}
                </span>
                <span className="text-[12px] text-ink-subtle">Everyone is in the To line</span>
              </div>
              <div className="overflow-hidden rounded-lg border border-line">
                {to.length > 0 ? (
                  <ul className="divide-y divide-line">
                    {to.map((e) => {
                      const name = nameOf(e);
                      return (
                        <li key={e} className="group flex min-h-10 items-center gap-3 px-3 py-1.5">
                          <span className="min-w-0 flex-1 truncate text-[13px]">
                            <span className="text-ink">{e}</span>
                            {name && <span className="text-ink-subtle"> · {name}</span>}
                          </span>
                          <button
                            type="button"
                            onClick={() => void removeOne(e)}
                            disabled={!!busy}
                            title={`Remove ${e}`}
                            aria-label={`Remove ${e}`}
                            className="grid size-7 shrink-0 place-items-center rounded-md text-ink-subtle transition hover:bg-canvas hover:text-ink disabled:opacity-40 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                          >
                            <IconX size={13} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="px-3 py-3 text-[13px] text-ink-subtle">Nobody gets the email yet. Add the first address below.</p>
                )}
                <div className="flex items-center gap-2 border-t border-line bg-canvas/50 px-2 py-1.5">
                  <input
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void addTyped();
                      }
                    }}
                    placeholder="Add email addresses — paste several at once"
                    inputMode="email"
                    autoComplete="off"
                    className="h-8 min-w-0 flex-1 bg-transparent px-1 text-[13px] text-ink outline-none placeholder:text-ink-subtle/80"
                  />
                  <Button size="sm" variant="secondary" onClick={() => void addTyped()} disabled={!draft.trim() || !!busy}>
                    Add
                  </Button>
                </div>
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t border-line pt-4 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-ink">Test email</p>
                <p className="text-[12px] text-ink-subtle">See how it looks before a real release. Left empty, it goes to you.</p>
              </div>
              <div className="flex w-full items-center gap-2 sm:w-auto">
                <Input
                  type="email"
                  value={testTo}
                  onChange={(e) => setTestTo(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && data.ready && !busy && void test()}
                  placeholder="Your email"
                  className="h-8 min-w-0 flex-1 text-[13px] sm:w-60"
                />
                <Button variant="secondary" size="sm" onClick={() => void test()} disabled={!data.ready || !!busy}>
                  {busy === "test" ? <Spinner /> : "Send test"}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  );
}
