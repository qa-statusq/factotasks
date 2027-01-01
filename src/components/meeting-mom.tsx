"use client";

import { useEffect, useMemo, useState } from "react";
import { fitTextarea } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/misc";
import { DateInput } from "@/components/ui/date-input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { useDialog } from "@/components/ui/dialog";
import { useSession } from "@/components/providers/session-provider";
import { mutate } from "@/lib/client-cache";
import { postJson } from "@/lib/http";
import { copyText } from "@/lib/compat";
import { openMail, devicePlatform } from "@/lib/compose-mail";
import { cn } from "@/lib/cn";
import { When } from "@/components/ui/live-time";
import { IconCheck, IconSend, IconX, IconAlert, IconLock, IconFile, IconTrash, IconCopy } from "@/components/ui/icons";
import type { MomDraft, MomTemplate, MomView } from "@/lib/mom";
import { MOM_FORMATS } from "@/lib/mom-formats";
import type { Me } from "@/lib/types";

/* ------------------------------------------------------------------ */
/* MOM mail                                                            */
/* ------------------------------------------------------------------ */

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Who signs the mail: the person sending it — their name only. */
export interface MomSigner {
  name: string;
}

export function signerOf(me: Me | null, fallback: string): MomSigner {
  const name = [me?.first_name, me?.last_name].filter(Boolean).join(" ").trim();
  return { name: name || fallback };
}

/** An app's heading: numbered in the points format when there are several ("1. InOut"). */
export const momHeading = (d: Pick<MomDraft, "template" | "groups">, gi: number) => `${d.template === "points" && d.groups.length > 1 ? `${gi + 1}. ` : ""}${d.groups[gi].app ?? ""}`;

/** The mail as HTML (pastes into Gmail with headings, bullets and a bold signature) and as plain text. */
export function renderMom(d: MomDraft, signer: MomSigner): { html: string; text: string } {
  const html: string[] = [
    `<p>${esc(d.greeting)}</p>`,
    `<p>${esc(d.intro)}</p>`,
  ];
  const text: string[] = [d.greeting, "", d.intro, ""];
  const points = d.template === "points";
  const bold = (topic: string | undefined) => (topic ? `<b>${esc(topic)}:</b> ` : "");
  const plain = (l: { topic?: string; text: string }) => `${l.topic ? `${l.topic}: ` : ""}${l.text}`;
  d.groups.forEach((g, gi) => {
    // Apps are set apart by a blank line, each under its own bold, underlined name.
    if (gi > 0) {
      html.push(`<p style="margin:0">&nbsp;</p>`);
      text.push("");
    }
    if (g.app) {
      const app = momHeading(d, gi);
      html.push(`<p style="margin:14px 0 8px;font-size:15px;font-weight:bold;color:#111">${esc(app)}</p>`);
      text.push(app, "");
    }
    for (const s of g.sections) {
      if (!s.lines.length) continue;
      if (s.key === "points") {
        // "• Topic: what was decided / will be done", one bullet each; the parts of a bigger point numbered under it.
        html.push(`<ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li style="margin:0 0 6px">${bold(l.topic)}${esc(l.text)}${l.subs?.length ? `<ol style="margin:6px 0 0;padding-left:22px">${l.subs.map((x) => `<li style="margin:0 0 4px">${bold(x.topic)}${esc(x.text)}</li>`).join("")}</ol>` : ""}</li>`).join("")}</ul>`);
        for (const l of s.lines) text.push(`• ${plain(l)}`, ...(l.subs ?? []).map((x, i) => `   ${i + 1}. ${plain(x)}`));
        text.push("");
        continue;
      }
      html.push(
        `<p style="margin:10px 0 2px"><b>${esc(s.heading)}</b></p><ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li>${esc(l.text)}</li>`).join("")}</ul>`,
      );
      text.push(s.heading, ...s.lines.map((l) => `• ${l.text}`), "");
    }
  });
  html.push(`<p style="margin-top:22px">${points ? "Best Regards" : "Best regards"},<br><b>${esc(signer.name)}</b></p>`);
  text.push("", points ? "Best Regards," : "Best regards,", signer.name);
  return { html: html.join(""), text: text.join("\n") };
}

async function copyRich(html: string, text: string): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const done = await Promise.race([
        navigator.clipboard
          .write([
            new ClipboardItem({
              "text/html": new Blob([html], { type: "text/html" }),
              "text/plain": new Blob([text], { type: "text/plain" }),
            }),
          ])
          .then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 2500)),
      ]);
      if (done) return true;
    }
  } catch {
    /* fall back to plain text */
  }
  return copyText(text);
}

/** One editable line of text that looks like the mail until clicked. */
function EditableText({
  value,
  onSave,
  editable,
  className,
  multiline,
}: {
  value: string;
  onSave: (v: string) => void;
  editable: boolean;
  className?: string;
  multiline?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  if (!editable) return <span className={className}>{value}</span>;
  if (editing) {
    const done = (v: string) => {
      const t = v.replace(/\s+/g, " ").trim();
      if (t && t !== value) onSave(t);
      setEditing(false);
    };
    const common = {
      autoFocus: true,
      defaultValue: value,
      onBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        done(e.target.value),
      onKeyDown: (
        e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          (e.target as HTMLElement).blur();
        }
        if (e.key === "Escape") setEditing(false);
      },
      className:
        "w-full min-w-0 rounded border border-line bg-canvas px-1.5 py-1 text-[16px] outline-none focus:border-ink/40 sm:py-0.5 sm:text-[length:inherit]",
    };
    return multiline ? (
      <textarea rows={2} {...common} ref={fitTextarea} onInput={(e) => fitTextarea(e.currentTarget)} className={cn(common.className, "resize-none")} />
    ) : (
      <input {...common} />
    );
  }
  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      className={cn(
        "max-w-full break-words rounded text-left decoration-dotted underline-offset-4 hover:bg-canvas hover:underline",
        className,
      )}
      title="Click to edit"
    >
      {value}
    </button>
  );
}

/** The numbered parts under a bigger point: each editable, each removable. */
function SubPoints({ subs, editable, onChange }: { subs: { topic: string; text: string }[]; editable: boolean; onChange: (subs: { topic: string; text: string }[]) => void }) {
  const set = (i: number, p: Partial<{ topic: string; text: string }>) => onChange(subs.map((x, k) => (k === i ? { ...x, ...p } : x)));
  return (
    <ol className="ml-5 mt-1.5 list-decimal space-y-1 marker:text-ink-subtle">
      {subs.map((x, i) => (
        <li key={`${i}-${x.topic}-${x.text}`} className="pl-0.5">
          <span className="inline-flex w-full max-w-full items-start gap-1">
            <span className="min-w-0 flex-1">
              {x.topic && (
                <>
                  <EditableText value={x.topic} editable={editable} className="align-top font-semibold after:content-[':']" onSave={(v) => set(i, { topic: v.replace(/:+$/, "") })} />{" "}
                </>
              )}
              <EditableText value={x.text} editable={editable} multiline className="align-top" onSave={(v) => set(i, { text: v })} />
            </span>
            {editable && (
              <button type="button" onClick={() => onChange(subs.filter((_, k) => k !== i))} className="mt-0.5 shrink-0 rounded p-1 text-ink-subtle opacity-60 hover:bg-canvas hover:text-red-600 hover:opacity-100 focus:opacity-100 sm:p-0.5 sm:opacity-30" aria-label="Leave this part out" title="Leave this part out">
                <IconX size={12} />
              </button>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** A one-time meeting's MOM format (a series has its own in its settings). */
export function MomFormatPicker({ value, onChange, disabled = false }: { value: MomTemplate; onChange: (v: MomTemplate) => void; disabled?: boolean }) {
  return (
    <div className="flex max-w-[24rem] flex-wrap gap-2">
      {MOM_FORMATS.map((f) => (
        <button
          key={f.value}
          type="button"
          onClick={() => onChange(f.value)}
          aria-pressed={value === f.value}
          disabled={disabled}
          className={cn("tap flex flex-auto items-center gap-2 whitespace-nowrap rounded-lg border bg-surface px-2.5 py-2 text-left text-[12.5px] font-medium text-ink transition-colors disabled:opacity-60", value === f.value ? "border-ink" : "border-line hover:bg-canvas")}
        >
          <span className={cn("grid size-4 shrink-0 place-items-center rounded-full border", value === f.value ? "border-ink bg-ink text-on-ink" : "border-line")}>{value === f.value && <IconCheck size={10} />}</span>
          <span className="min-w-0">{f.label}</span>
        </button>
      ))}
    </div>
  );
}

export function MomCard({
  meetingId,
  view,
  checked,
  onChange,
  actionsLeft = 0,
  decisionsCount = 0,
  seriesMeeting = false,
  template = view.template,
  onTemplate,
}: {
  meetingId: string;
  view: MomView & { can_edit?: boolean };
  checked: boolean;
  onChange: () => void;
  /** Action items from the recording that nobody added as a task yet. */
  actionsLeft?: number;
  /** Decisions heard in the recording. */
  decisionsCount?: number;
  /** A series meeting: its apps can have open tasks that belong to another meeting (or none). */
  seriesMeeting?: boolean;
  /** The format the next make uses. */
  template?: MomTemplate;
  /** One-time meetings: pick it here (a series meeting follows its series). */
  onTemplate?: (v: MomTemplate) => void;
}) {
  const url = `/api/meetings/${meetingId}/mom`;
  const { isAdmin, me } = useSession();
  const { toast } = useToast();
  const { confirm } = useDialog();
  const [busy, setBusy] = useState<null | "make" | "save" | "final">(null);
  // Unsaved edits live here; otherwise the saved copy from the server is shown (another admin's change included).
  const [local, setLocal] = useState<MomDraft | null>(null);
  const draft = local ?? view.draft;
  const dirty = local !== null;
  const [deadline, setDeadline] = useState(view.deadline);
  const [includeOpen, setIncludeOpen] = useState(view.include_open);
  const [includeOthers, setIncludeOthers] = useState(!!view.include_others);
  const [includeDone, setIncludeDone] = useState(view.include_done);
  // Made from the action items alone before the list was checked: the next make includes the tasks AND those items.
  const [includeActions, setIncludeActions] = useState(view.actions !== "none");
  const [includeDecisions, setIncludeDecisions] = useState(view.decisions);
  // Admins, and the members picked to edit the MOM: edit, finalize and unfinalize it; make it (editors twice per meeting).
  const canManage = isAdmin || !!view.can_edit;
  const canMake = isAdmin || (!!view.can_edit && (view.makes_left ?? 0) > 0);
  const [settings, setSettings] = useState(canMake && !view.draft);
  const final = view.status === "final";
  // Someone (maybe in another tab) is making it right now: everything waits, and the card
  // checks every few seconds so the new MOM shows the moment it's ready.
  const makingElsewhere = busy !== "make" ? view.making : null;
  const editable = canManage && !final && !makingElsewhere;
  const format = draft?.template ?? template;
  useEffect(() => {
    if (!makingElsewhere) return;
    const t = setInterval(onChange, 5000);
    return () => clearInterval(t);
  }, [makingElsewhere, onChange]);

  async function act(
    body: Record<string, unknown>,
    which: "make" | "save" | "final",
    okMsg: string,
  ) {
    setBusy(which);
    // "Make" waits for the AI wording (the server allows 2 minutes); every change carries the copy it
    // was made on, so a change someone else made in the meantime is never overwritten.
    const r = await postJson<{ mom?: MomView; error?: string }>(
      url,
      body.action === "make" ? body : { base: view.updated_at ?? null, ...body },
      "POST",
      body.action === "make" ? 125_000 : 20_000,
    );
    setBusy(null);
    if (!r.ok || !r.data?.mom) {
      toast(r.data?.error || "Couldn't save the MOM", "error");
      // Someone else got there first (or is making it): show the latest.
      if (r.status === 409 || r.status === 0) onChange();
      return null;
    }
    mutate(url, { mom: { ...r.data.mom, can_edit: view.can_edit, makes_left: r.data.mom.makes_left ?? view.makes_left } });
    setLocal(null);
    onChange();
    if (r.data.mom.draft?.warning && which === "make")
      toast(r.data.mom.draft.warning, "error");
    else toast(okMsg);
    // The saved copy: a follow-up change (finalize right after a save) must build on it, not on the props.
    return r.data.mom;
  }

  async function make() {
    if (
      draft &&
      !(await confirm({
        title: "Make the MOM again?",
        message:
          "It is rebuilt from the tasks as they are now; edits you made to the lines are replaced.",
        confirmLabel: "Make again",
      }))
    )
      return;
    if (
      await act(
        {
          action: "make",
          ...(onTemplate ? { template } : {}),
          deadline,
          include_open: includeOpen,
          include_others: seriesMeeting && includeOthers,
          include_done: includeDone,
          actions: includeActions && actionsLeft > 0 ? "extra" : "none",
          decisions: includeDecisions && decisionsCount > 0,
        },
        "make",
        "MOM ready — check it, then finalize",
      )
    )
      setSettings(false);
  }
  async function discard() {
    if (!(await confirm({ title: "Discard this MOM draft?", message: "The draft and any edits to its lines are removed. You can make the MOM again any time.", confirmLabel: "Discard", tone: "danger" }))) return;
    if (await act({ action: "discard" }, "make", "MOM draft discarded")) setSettings(true);
  }
  const saveEdits = () =>
    draft && act({ action: "save", draft }, "save", "Changes saved");
  async function finalize() {
    // Unsaved edits are saved first; finalize then carries the copy that save returned
    // (view.updated_at is still the pre-save one here, which would always be refused as stale).
    let base = view.updated_at ?? null;
    if (dirty && draft) {
      const saved = await act({ action: "save", draft }, "save", "Changes saved");
      if (!saved) return;
      base = saved.updated_at ?? null;
    }
    await act(
      { action: "finalize", base },
      "final",
      "MOM finalized — everyone on the meeting can see it",
    );
  }

  const edit = (fn: (d: MomDraft) => MomDraft) => {
    if (draft) setLocal(fn(draft));
  };
  const mapLine = (
    gi: number,
    si: number,
    f: (
      lines: MomDraft["groups"][number]["sections"][number]["lines"],
    ) => MomDraft["groups"][number]["sections"][number]["lines"],
  ) =>
    edit((d) => ({
      ...d,
      groups: d.groups
        .map((g, a) =>
          a !== gi
            ? g
            : {
                ...g,
                sections: g.sections
                  .map((s, b) => (b !== si ? s : { ...s, lines: f(s.lines) }))
                  .filter((s) => s.lines.length),
              },
        )
        .filter((g) => g.sections.length),
    }));

  // Signed by whoever is looking at it (and so sends it): their own name.
  const signer = useMemo(() => signerOf(me, draft?.signature ?? ""), [me, draft?.signature]);
  const rendered = useMemo(() => (draft ? renderMom(draft, signer) : null), [draft, signer]);
  const total =
    draft?.groups.reduce(
      (n, g) => n + g.sections.reduce((m, s) => m + s.lines.length, 0),
      0,
    ) ?? 0;
  // The mail with people, subject and text filled in: the Gmail app on a phone, Gmail on the web on a
  // computer. The formatted copy (bold headings) also goes on the clipboard to paste over the plain text.
  const sendByMail = () => {
    if (!draft || !rendered) return;
    const { bodyIncluded, target } = openMail({ to: draft.recipients.map((r) => r.email), subject: draft.subject, body: rendered.text });
    void copyRich(rendered.html, rendered.text);
    toast(
      bodyIncluded
        ? target === "gmail-web"
          ? "Gmail opened with the mail filled in. For bold headings, select the body and paste — the formatted copy is on your clipboard."
          : "Opening the mail app with the mail filled in…"
        : "The mail is too long to fill in — paste it into the body (it's copied).",
    );
  };
  const onPhone = typeof navigator !== "undefined" && devicePlatform() !== "desktop";

  return (
    <section className={cn("overflow-hidden rounded-xl border bg-surface", final ? "border-emerald-200" : "border-line")}>
      {/* Header: what it is, its state, and what can be done with it. */}
      <header className={cn("flex flex-col gap-3 px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center", final ? "bg-emerald-50/70" : "")}>
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg", final ? "bg-emerald-100 text-emerald-700" : "bg-canvas text-ink-muted ring-1 ring-inset ring-line")}>
            {final ? <IconLock size={15} /> : <IconFile size={15} />}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-ink">
              Minutes of the meeting
              {final ? <Badge tone="success">Final</Badge> : draft ? <Badge tone="warning">Draft</Badge> : null}
            </h2>
            <p className="mt-0.5 text-[12px] text-ink-subtle">
              {format === "points" ? "Discussion points" : "With timeline"}
              {" · "}
              {final ? (
                <>
                  Finalized{view.finalized_by ? ` by ${view.finalized_by}` : ""}
                  {view.finalized_at && (
                    <>
                      {" · "}
                      <When iso={view.finalized_at} />
                    </>
                  )}
                </>
              ) : draft ? (
                dirty ? "Unsaved changes" : editable ? "Click any line to change it" : "Being prepared"
              ) : (
                checked ? "Not made yet" : "Mark the task list done, then make it"
              )}
            </p>
          </div>
        </div>
        {draft && (
          <div className="flex flex-wrap items-center gap-2">
            {rendered && (
              <>
                <Button variant="secondary" size="sm" onClick={async () => ((await copyRich(rendered.html, rendered.text)) ? toast("Mail copied — paste it into the mail body") : toast("Couldn't copy", "error"))}>
                  Copy mail
                </Button>
                {isAdmin && (
                  <Button variant="secondary" size="sm" onClick={sendByMail} title={onPhone ? "A new mail in the Gmail app with the people, subject and text filled in" : "A new Gmail message with the people, subject and text filled in"}>
                    <IconSend size={13} /> {onPhone ? "Gmail app" : "Open in Gmail"}
                  </Button>
                )}
              </>
            )}
            {final && canManage && (
              <Button variant="secondary" size="sm" onClick={() => act({ action: "unfinalize" }, "final", "Back to draft — edit and finalize again")} disabled={!!busy}>
                {busy === "final" ? <Spinner /> : null} Unfinalize
              </Button>
            )}
            {isAdmin && editable && (
              <Button variant="secondary" size="sm" onClick={discard} disabled={!!busy} title="Remove this draft" aria-label="Discard draft">
                <IconTrash size={13} />
              </Button>
            )}
            {editable && dirty && (
              <Button variant="secondary" size="sm" onClick={saveEdits} disabled={!!busy}>
                {busy === "save" ? <Spinner /> : null} Save
              </Button>
            )}
            {editable && (
              <Button size="sm" onClick={finalize} disabled={!!busy || total === 0}>
                {busy === "final" ? <Spinner /> : <IconCheck size={14} />} Finalize
              </Button>
            )}
          </div>
        )}
      </header>

      {makingElsewhere && (
        <div className="flex items-center gap-2.5 border-t border-line/70 bg-canvas/50 px-4 py-3 text-[12.5px] text-ink-muted sm:px-5">
          <Spinner />
          <span>
            <span className="font-medium text-ink">{makingElsewhere.by}</span> is making the MOM right now — it will show here in a moment.
          </span>
        </div>
      )}

      {canMake && !final && !makingElsewhere && (settings || !draft) && (
        <div className="border-t border-line/70">
          <div className="grid gap-x-6 gap-y-4 px-4 py-4 text-[12.5px] sm:grid-cols-[9rem_minmax(0,1fr)] sm:px-5">
            <p className="font-medium text-ink sm:pt-0.5">Format</p>
            <div className="min-w-0">
              {onTemplate ? <MomFormatPicker value={template} onChange={onTemplate} disabled={!!busy} /> : <p className="font-medium text-ink">{template === "points" ? "Discussion points" : "With timeline"}</p>}
              <p className={cn("text-[12px] text-ink-subtle", onTemplate ? "mt-1.5" : "mt-0.5")}>
                {template === "points"
                  ? "App by app — each point a short topic, what was discussed or decided, and who does it when that is known."
                  : "App by app — tasks with the date they are due."}{" "}
                {!onTemplate && "Set per series in the series settings."}
              </p>
            </div>

            {template !== "points" && (
              <>
                <p className="font-medium text-ink sm:pt-2">Tasks due by</p>
                <div className="w-full max-w-[14rem]">
                  <DateInput value={deadline} onChange={setDeadline} clearable={false} />
                </div>
              </>
            )}

            <p className="font-medium text-ink sm:pt-0.5">Also include</p>
            <div className="flex min-w-0 flex-col gap-3">
              <Switch checked={includeOpen} onChange={setIncludeOpen} label="This meeting's other open tasks" description="Open tasks attached to this meeting that weren't given in it, including ones carried from earlier meetings. Off: only the tasks added to this meeting." />
              {seriesMeeting && (
                <Switch checked={includeOthers} onChange={setIncludeOthers} label="Open tasks from outside this meeting" description="Open tasks of this meeting's apps that are attached to another meeting, or to none." />
              )}
              <Switch checked={includeDone} onChange={setIncludeDone} label="Tasks already completed" />
              {actionsLeft > 0 && (
                <Switch
                  checked={includeActions}
                  onChange={setIncludeActions}
                  label={`Action items not added as tasks (${actionsLeft})`}
                  description="From the recording: the points nobody has added as a task yet are written in too, next to the meeting's tasks."
                />
              )}
              {decisionsCount > 0 && (
                <Switch
                  checked={includeDecisions}
                  onChange={setIncludeDecisions}
                  label={`Decisions from the recording (${decisionsCount})`}
                  description={template === "points" ? "What was decided or agreed, and what was discussed with a clear result, written in with the other points." : "What was decided or agreed, under a Decisions heading in each app. Turn on either switch, or both."}
                />
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-line/70 bg-canvas/40 px-4 py-3 sm:flex-row sm:items-center sm:px-5">
            <p className={cn("min-w-0 flex-1 text-[12px]", !checked ? "text-amber-700" : "text-ink-subtle")}>
              {!checked
                ? "Mark the task list done first, so the MOM has every task."
                : !isAdmin && view.makes_left != null
                  ? `You can make it ${view.makes_left} more time${view.makes_left === 1 ? "" : "s"} for this meeting.`
                  : draft
                    ? "Making it again rebuilds every line from the tasks as they are now."
                    : "The lines are written from the checked tasks — this takes up to a minute."}
            </p>
            <div className="flex items-center gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
              {draft && (
                <Button variant="secondary" size="sm" onClick={() => setSettings(false)} disabled={!!busy}>
                  Cancel
                </Button>
              )}
              <Button size="sm" onClick={make} disabled={!!busy || !deadline || (!checked && !draft)}>
                {busy === "make" ? <Spinner /> : null} {busy === "make" ? "Making…" : draft ? "Make again" : "Make MOM"}
              </Button>
            </div>
          </div>
        </div>
      )}
      {!isAdmin && view.can_edit && !final && !draft && !canMake && (
        <p className="border-t border-line/70 px-4 py-3 text-[12.5px] text-ink-subtle sm:px-5">You have made this meeting&apos;s MOM twice already — ask an admin to make it again.</p>
      )}

      {busy === "make" && (
        <div className="flex items-center gap-2 border-t border-line/70 px-4 py-6 text-[13px] text-ink-muted sm:px-5">
          <Spinner /> Writing the lines — this can take up to a minute. Keep this page open.
        </div>
      )}

      {draft && (
        <>
          {/* The mail's envelope: subject and who it goes to. */}
          <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-y border-line/70 bg-canvas/40 px-4 py-3 text-[12.5px] sm:px-5">
            <dt className="text-ink-subtle">Subject</dt>
            <dd className="flex min-w-0 items-start gap-1.5">
              <EditableText value={draft.subject} editable={editable} onSave={(v) => edit((d) => ({ ...d, subject: v }))} className="min-w-0 font-semibold text-ink" />
              <button type="button" onClick={async () => ((await copyText(draft.subject)) ? toast("Subject copied") : toast("Couldn't copy", "error"))} className="tap shrink-0 rounded p-0.5 text-ink-subtle hover:bg-canvas hover:text-ink" aria-label="Copy subject" title="Copy subject">
                <IconCopy size={13} />
              </button>
            </dd>
            {isAdmin && (
              <>
                <dt className="text-ink-subtle">To</dt>
                <dd className="min-w-0 truncate text-ink-muted" title={draft.recipients.map((r) => r.email).join(", ")}>
                  {draft.recipients.length ? draft.recipients.map((r) => r.name || r.email).join(", ") : <span className="text-ink-subtle">Add the people in the mail</span>}
                </dd>
              </>
            )}
          </dl>

          {editable && (!checked || draft.warning || (canMake && !settings)) && (
            <div className="flex flex-col gap-2 px-4 pt-3 sm:px-5">
              {!checked && (
                <p className="flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
                  <IconAlert size={13} className="mt-0.5 shrink-0" /> The task list is open again. Add what was missed, mark it done, then make the MOM again.
                </p>
              )}
              {draft.warning && (
                <p className="flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
                  <IconAlert size={13} className="mt-0.5 shrink-0" /> {draft.warning}
                </p>
              )}
              {canMake && !settings && (
                <button type="button" onClick={() => setSettings(true)} className="self-end text-[12px] text-ink-subtle hover:text-ink hover:underline">
                  {onTemplate ? "Make again with new tasks, a new date or another format…" : "Make again with new tasks or a new date…"}
                </button>
              )}
            </div>
          )}

          {/* The mail itself, as it will read. */}
          <div className="break-words px-4 py-5 text-[13.5px] leading-[1.65] text-ink sm:px-5 sm:py-6">
            <div className="max-w-[78ch]">
              <EditableText value={draft.greeting} editable={editable} onSave={(v) => edit((d) => ({ ...d, greeting: v }))} />
              <div className="mt-2 text-ink-muted">
                <EditableText value={draft.intro} editable={editable} multiline onSave={(v) => edit((d) => ({ ...d, intro: v }))} />
              </div>
              {total === 0 && <p className="mt-4 text-ink-subtle">No tasks to list.</p>}

              <div className="mt-6 flex flex-col gap-7">
                {draft.groups.map((g, gi) => {
                  const count = g.sections.reduce((n, s) => n + s.lines.length, 0);
                  return (
                    <section key={g.app ?? "all"}>
                      {g.app && (
                        <div className="mb-3 flex items-baseline gap-2 border-b border-line/80 pb-1.5">
                          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{momHeading(draft, gi)}</h3>
                          <span className="text-[11.5px] text-ink-subtle">
                            {count} {format === "points" ? (count === 1 ? "point" : "points") : count === 1 ? "task" : "tasks"}
                          </span>
                        </div>
                      )}
                      {g.sections.map((s, si) => (
                        <div key={s.key} className={cn(s.key !== "points" && "mt-3 first:mt-0")}>
                          {s.heading && <p className="mb-1 text-[13px] font-semibold text-ink">{s.heading}</p>}
                          <ul className="ml-5 list-disc space-y-1.5 marker:text-ink-subtle">
                            {s.lines.map((l) => (
                              <li key={l.task_id || l.text} className="group pl-0.5">
                                <span className="inline-flex w-full max-w-full items-start gap-1">
                                  <span className="min-w-0 flex-1">
                                    {s.key === "points" && !!l.topic && (
                                      <>
                                        <EditableText value={l.topic} editable={editable} className="align-top font-semibold after:content-[':']" onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, topic: v.replace(/:+$/, "") } : x)))} />{" "}
                                      </>
                                    )}
                                    <EditableText value={l.text} editable={editable} multiline className="align-top" onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, text: v } : x)))} />
                                    {!!l.subs?.length && (
                                      <SubPoints subs={l.subs} editable={editable} onChange={(subs) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, subs } : x)))} />
                                    )}
                                  </span>
                                  {editable && (
                                    <button
                                      type="button"
                                      onClick={() => mapLine(gi, si, (ls) => ls.filter((x) => x !== l))}
                                      className="mt-0.5 shrink-0 rounded p-1 text-ink-subtle opacity-60 hover:bg-canvas sm:p-0.5 sm:opacity-0 hover:text-red-600 hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
                                      aria-label="Leave this line out"
                                      title="Leave this line out"
                                    >
                                      <IconX size={12} />
                                    </button>
                                  )}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </section>
                  );
                })}
              </div>

              <div className="mt-8">
                <p className="text-ink-muted">{format === "points" ? "Best Regards," : "Best regards,"}</p>
                <p className="font-semibold">{signer.name}</p>
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
