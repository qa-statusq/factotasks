"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { PageHeader, LoadError, Spinner } from "@/components/ui/misc";
import { PanelSkeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { useSession } from "@/components/providers/session-provider";
import { useCachedFetch, mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { useOnChange } from "@/lib/use-on-change";
import { cn } from "@/lib/cn";
import type { Settings } from "@/lib/settings";
import { StorageSettings } from "@/components/storage-settings";

const POLICIES: { value: Settings["approval_policy"]["mode"]; label: string; hint: string }[] = [
  { value: "done_only", label: "Review completions only", hint: "Members move tasks freely; marking Done or Cancelled waits for an admin. The default — low friction, with a check where it matters." },
  { value: "all", label: "Review every status change", hint: "Every member status change (even To do → In progress) waits for approval. Strict; expect a bigger queue." },
  { value: "none", label: "No review", hint: "Members apply any status directly. Admins still see everything in Activity." },
];

const CHAT_ACCESS: { value: Settings["chat_access"]; label: string; hint: string }[] = [
  { value: "all", label: "Everyone", hint: "Every active person has Chat: one-to-one chats, groups and one group per app." },
  { value: "admins", label: "Admins only", hint: "Try it out first: only admins see Chat. Members' chats are kept and come back when it's opened to everyone." },
  { value: "off", label: "Off", hint: "Chat is hidden for everyone. Nothing is deleted; messages still expire after 3 months." },
];

export default function SettingsPage() {
  const router = useRouter();
  const { me, isAdmin, loading: sessionLoading, error: sessionError, refresh: sessionRefresh } = useSession();
  const { data, loading, error, refresh } = useCachedFetch<{ settings: Settings }>(isAdmin ? "/api/settings" : null);
  // Members are sent home from an effect, never from render (React warns about
  // updating the Router while this component renders).
  useEffect(() => {
    if (!sessionLoading && me && !isAdmin) router.replace("/");
  }, [sessionLoading, me, isAdmin, router]);
  if (sessionError) return <LoadError title="Couldn't check who you are" onRetry={sessionRefresh} />;
  if (!sessionLoading && !isAdmin) return null;
  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      <PageHeader title="Settings" description="Workspace-wide rules. Changes apply immediately for everyone." />
      {loading || sessionLoading ? <PanelSkeleton /> : error && !data ? <LoadError onRetry={refresh} /> : data ? <SettingsForm settings={data.settings} /> : null}
      {isAdmin && <StorageSettings />}
    </div>
  );
}

function SettingsForm({ settings }: { settings: Settings }) {
  const { toast } = useToast();
  const [mode, setMode] = useState(settings.approval_policy.mode);
  const [name, setName] = useState(settings.workspace_name);
  const [chat, setChat] = useState(settings.chat_access);
  const [days, setDays] = useState(String(settings.stale_nudge_days));
  const [standup, setStandup] = useState(!!settings.standup_on);
  const [busy, setBusy] = useState(false);
  useOnChange(settings, () => {
    setMode(settings.approval_policy.mode);
    setName(settings.workspace_name);
    setChat(settings.chat_access);
    setDays(String(settings.stale_nudge_days));
    setStandup(!!settings.standup_on);
  });
  const daysN = Number(days);
  const daysOk = Number.isInteger(daysN) && daysN >= 1 && daysN <= 30;
  const dirty = mode !== settings.approval_policy.mode || name !== settings.workspace_name || chat !== settings.chat_access || days !== String(settings.stale_nudge_days);

  // The standup switch saves on its own, at once: as part of the Save button it was easy to flip and
  // leave the page without saving (it then stayed off and the Dashboard card never appeared).
  async function saveStandup(on: boolean) {
    setStandup(on);
    const { ok, data } = await postJson("/api/settings", { standup_on: on }, "PATCH");
    if (!ok) {
      setStandup(!on);
      return toast(data?.error || "Couldn't save the standup setting", "error");
    }
    toast(on ? "Standup is on — it shows on everyone's Dashboard on weekdays" : "Standup is off");
    mutate("/api/settings");
    mutate("/api/standup");
  }

  async function save() {
    if (busy) return;
    if (!daysOk) return toast("Check-in days must be between 1 and 30", "error");
    setBusy(true);
    const { ok, data } = await postJson("/api/settings", { approval_policy: { mode }, workspace_name: name, chat_access: chat, stale_nudge_days: daysN }, "PATCH");
    setBusy(false);
    if (ok) {
      toast("Settings saved");
      mutate("/api/settings");
      mutate("/api/standup"); // the Dashboard's standup card shows / hides with the switch
    } else toast(data?.error || "Couldn't save", "error");
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Approval policy</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-2">
          {POLICIES.map((p) => (
            <label key={p.value} className={cn("flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-colors", mode === p.value ? "border-brand-300 bg-brand-50/50" : "border-line hover:bg-canvas")}>
              <input type="radio" name="policy" value={p.value} checked={mode === p.value} onChange={() => setMode(p.value)} className="mt-1 accent-brand-600" />
              <span>
                <span className="block text-sm font-medium text-ink">{p.label}</span>
                <span className="block text-xs leading-relaxed text-ink-muted">{p.hint}</span>
              </span>
            </label>
          ))}
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Tasks</CardTitle>
        </CardHeader>
        <CardBody>
          <Field label="Check in on quiet tasks after" hint="A task left “In progress” with no change or comment for this many working days gets a “Still working on it?” check-in for its people (Still on it / Blocked / Done). 1–30 days.">
            <div className="flex items-center gap-2.5">
              <Input type="number" inputMode="numeric" min={1} max={30} step={1} value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={!daysOk} aria-label="Working days before a check-in" className="max-w-[6rem] tabular-nums" />
              <span className="text-sm text-ink-muted">working days</span>
            </div>
          </Field>
          <div className="mt-4 border-t border-line pt-4">
            <Switch checked={standup} onChange={(v) => void saveStandup(v)} label="Standup without a meeting (saves at once)" description="Weekdays at 10:00 everyone gets a push: pick today's tasks, say if anything blocks you (admins hear about a blocker at once). At 11:30 each app's group gets one standup post with its people's answers." />
          </div>
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Chat</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-2">
          {CHAT_ACCESS.map((p) => (
            <label key={p.value} className={cn("flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-colors", chat === p.value ? "border-brand-300 bg-brand-50/50" : "border-line hover:bg-canvas")}>
              <input type="radio" name="chat-access" value={p.value} checked={chat === p.value} onChange={() => setChat(p.value)} className="mt-1 accent-brand-600" />
              <span>
                <span className="block text-sm font-medium text-ink">{p.label}</span>
                <span className="block text-xs leading-relaxed text-ink-muted">{p.hint}</span>
              </span>
            </label>
          ))}
          <p className="text-xs text-ink-subtle">Open tabs pick the change up when they next load the page.</p>
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Workspace</CardTitle>
        </CardHeader>
        <CardBody>
          <Field label="Team name" hint="Shown on the meeting deck's title slide.">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className="sm:max-w-sm" />
          </Field>
        </CardBody>
      </Card>
      <div className="flex justify-end">
        <Button onClick={save} disabled={!dirty || busy}>
          {busy ? <Spinner /> : "Save settings"}
        </Button>
      </div>
    </>
  );
}
