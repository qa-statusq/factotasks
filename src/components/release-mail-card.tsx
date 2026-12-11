"use client";

import { useMemo, useState } from "react";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { Spinner } from "@/components/ui/misc";
import { PeoplePicker } from "@/components/ui/people-picker";
import { useToast } from "@/components/ui/toast";
import { IconX } from "@/components/ui/icons";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import type { UserBrief } from "@/lib/types";

type Conf = { to: string[]; on: boolean; ready: boolean; from: string | null; schema: boolean };
const TEST_TO_KEY = "ft-release-test-to";
const isEmail = (s: string) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i.test(s.trim());

/**
 * Settings → Release emails: who gets the email when a version of this app is released.
 * Team members are picked by name (their email is stored); other addresses are typed.
 * Every change saves at once; a failed save puts the list back.
 */
export function ReleaseMailCard({ appId, users }: { appId: string; users: UserBrief[] }) {
  const key = `/api/apps/${appId}/release-mail`;
  const { toast } = useToast();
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
  const memberIds = to.map((e) => byEmail.get(e)?.id).filter((x): x is string => !!x);
  const others = to.filter((e) => !byEmail.has(e));

  async function save(patch: { to?: string[]; on?: boolean }) {
    if (!data) return false;
    const before = data;
    mutate(key, { ...data, ...patch });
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

  const setMembers = (ids: string[]) => {
    const emails = ids.map((id) => users.find((u) => u.id === id)?.email.toLowerCase()).filter((x): x is string => !!x);
    void save({ to: [...emails, ...others] });
  };

  async function addTyped() {
    const parts = draft.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!parts.length) return;
    const bad = parts.find((p) => !isEmail(p));
    if (bad) return toast(`“${bad}” isn't a valid email address`, "error");
    if (await save({ to: [...new Set([...to, ...parts])] })) setDraft("");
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
            <Switch checked={data.on} onChange={(v) => void save({ on: v })} label="Send automatically" description={data.from ? `Sent from ${data.from} the moment a version is marked released.` : "Sent the moment a version is marked released."} />
            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-ink">Team members</span>
              <PeoplePicker users={users} value={memberIds} onChange={setMembers} placeholder="Add team members…" max={100} />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-ink">Other email addresses</span>
              {others.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {others.map((e) => (
                    <span key={e} className="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-1 text-[12.5px] text-ink">
                      <span className="truncate">{e}</span>
                      <button type="button" aria-label={`Remove ${e}`} className="text-ink-subtle hover:text-ink" onClick={() => void save({ to: to.filter((x) => x !== e) })}>
                        <IconX size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void addTyped();
                    }
                  }}
                  placeholder="name@company.com"
                  inputMode="email"
                  className="min-w-0 flex-[1_1_220px]"
                />
                <Button variant="secondary" onClick={() => void addTyped()} disabled={!draft.trim() || !!busy}>
                  Add
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <span className="text-[12.5px] text-ink-subtle">{to.length ? `${to.length} ${to.length === 1 ? "person gets" : "people get"} the email. Recipients don't see each other.` : "Nobody gets the email yet."}</span>
              <div className="flex w-full items-center gap-2 sm:w-auto">
                <Input
                  type="email"
                  value={testTo}
                  onChange={(e) => setTestTo(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && data.ready && !busy && void test()}
                  placeholder="Test to (default: your email)"
                  className="h-8 min-w-0 flex-1 text-[13px] sm:w-56"
                />
                <Button variant="secondary" size="sm" onClick={() => void test()} disabled={!data.ready || !!busy}>
                  {busy === "test" ? <Spinner /> : "Send test email"}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardBody>
    </Card>
  );
}
