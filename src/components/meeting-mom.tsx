"use client";

import { useMemo, useState } from "react";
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
import { IconCheck, IconSend, IconX, IconAlert, IconLock, IconFile, IconTrash } from "@/components/ui/icons";
import type { MomDraft, MomView } from "@/lib/mom";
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

/** The mail as HTML (pastes into Gmail with headings, bullets and a bold signature) and as plain text. */
export function renderMom(d: MomDraft, signer: MomSigner): { html: string; text: string } {
  const html: string[] = [
    `<p>${esc(d.greeting)}</p>`,
    `<p>${esc(d.intro)}</p>`,
  ];
  const text: string[] = [d.greeting, "", d.intro, ""];
  d.groups.forEach((g, gi) => {
    // Apps are set apart by a blank line, each under its own bold, underlined name.
    if (gi > 0) {
      html.push(`<p style="margin:0">&nbsp;</p>`);
      text.push("");
    }
    if (g.app) {
      html.push(`<p style="margin:14px 0 6px;font-size:15px"><b><u>${esc(g.app)}</u></b></p>`);
      text.push(g.app, "");
    }
    for (const s of g.sections) {
      if (!s.lines.length) continue;
      if (s.key === "points") {
        // "• Topic: what was decided / will be done", one bullet each.
        html.push(`<ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li style="margin:0 0 6px">${l.topic ? `<b>${esc(l.topic)}:</b> ` : ""}${esc(l.text)}</li>`).join("")}</ul>`);
        for (const l of s.lines) text.push(`• ${l.topic ? `${l.topic}: ` : ""}${l.text}`);
        text.push("");
        continue;
      }
      html.push(
        `<p style="margin:10px 0 2px"><b>${esc(s.heading)}</b></p><ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li>${esc(l.text)}</li>`).join("")}</ul>`,
      );
      text.push(s.heading, ...s.lines.map((l) => `• ${l.text}`), "");
    }
  });
  html.push(`<p style="margin-top:22px">Best regards,<br><b>${esc(signer.name)}</b></p>`);
  text.push("", "Best regards,", signer.name);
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
      <textarea rows={2} {...common} />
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

export function MomCard({
  meetingId,
  title,
  view,
  checked,
  onChange,
}: {
  meetingId: string;
  title: string;
  view: MomView & { can_edit?: boolean };
  checked: boolean;
  onChange: () => void;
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
  const [includeDone, setIncludeDone] = useState(view.include_done);
  // Admins, and the members picked to edit the MOM: edit, finalize and unfinalize it; make it (editors twice per meeting).
  const canManage = isAdmin || !!view.can_edit;
  const canMake = isAdmin || (!!view.can_edit && (view.makes_left ?? 0) > 0);
  const [settings, setSettings] = useState(canMake && !view.draft);
  const final = view.status === "final";
  const editable = canManage && !final;
  const format = draft?.template ?? view.template;

  async function act(
    body: Record<string, unknown>,
    which: "make" | "save" | "final",
    okMsg: string,
  ) {
    setBusy(which);
    const r = await postJson<{ mom?: MomView; error?: string }>(url, body);
    setBusy(null);
    if (!r.ok || !r.data?.mom) {
      toast(r.data?.error || "Couldn't save the MOM", "error");
      return false;
    }
    mutate(url, { mom: { ...r.data.mom, can_edit: view.can_edit, makes_left: r.data.mom.makes_left ?? view.makes_left } });
    setLocal(null);
    onChange();
    if (r.data.mom.draft?.warning && which === "make")
      toast(r.data.mom.draft.warning, "error");
    else toast(okMsg);
    return true;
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
          deadline,
          include_open: includeOpen,
          include_done: includeDone,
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
    if (
      dirty &&
      draft &&
      !(await act({ action: "save", draft }, "save", "Changes saved"))
    )
      return;
    await act(
      { action: "finalize" },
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
      {final && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-emerald-200 bg-emerald-50 px-3 py-2 text-[12.5px] text-emerald-800 sm:px-4">
          <IconLock size={13} className="shrink-0" />
          <span className="font-semibold">Final MOM</span>
          <span className="text-emerald-700">
            {view.finalized_by ? `· finalized by ${view.finalized_by}` : ""}
            {view.finalized_at && (
              <>
                {" · "}
                <When iso={view.finalized_at} />
              </>
            )}
          </span>
          <span className="w-full text-[11.5px] text-emerald-700 sm:ml-auto sm:w-auto">Everyone on the meeting can read it</span>
        </div>
      )}

      <header className="flex flex-col gap-3 border-b border-line/80 px-3 py-3 sm:px-4 lg:flex-row lg:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", final ? "bg-emerald-50 text-emerald-700" : "bg-canvas text-ink-muted")}>
            <IconFile size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-ink">
              Minutes of the meeting
              {!final && draft && <Badge tone="warning">Draft</Badge>}
              <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-medium text-ink-subtle ring-1 ring-inset ring-line">{format === "points" ? "Discussion points" : "With timeline"}</span>
            </h2>
            <p className="mt-0.5 text-[12px] text-ink-subtle">
              {final
                ? "Copy it or open it in Gmail to send."
                : draft
                  ? dirty
                    ? "Unsaved changes — save them or finalize."
                    : editable
                      ? "Click any line to change it. Finalize when it reads right."
                      : "Being prepared."
                  : `Made from the ${checked ? "checked " : ""}tasks of ${title}.`}
            </p>
          </div>
        </div>
        {draft && (
          <div className="flex flex-wrap items-center gap-2">
            {rendered && (
              <>
                <Button variant="secondary" size="sm" onClick={async () => ((await copyText(draft.subject)) ? toast("Subject copied") : toast("Couldn't copy", "error"))}>
                  Copy subject
                </Button>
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
            {(editable || (final && canManage)) && <span className="mx-0.5 hidden h-5 w-px bg-line sm:block" aria-hidden />}
            {final && canManage && (
              <Button variant="secondary" size="sm" onClick={() => act({ action: "unfinalize" }, "final", "Back to draft — edit and finalize again")} disabled={!!busy}>
                {busy === "final" ? <Spinner /> : <IconLock size={13} />} Unfinalize
              </Button>
            )}
            {isAdmin && editable && (
              <Button variant="danger" size="sm" onClick={discard} disabled={!!busy} title="Remove this draft">
                <IconTrash size={13} /> Discard
              </Button>
            )}
            {editable && dirty && (
              <Button variant="secondary" size="sm" onClick={saveEdits} disabled={!!busy}>
                {busy === "save" ? <Spinner /> : null} Save changes
              </Button>
            )}
            {editable && (
              <Button size="sm" onClick={finalize} disabled={!!busy || total === 0}>
                {busy === "final" ? <Spinner /> : <IconCheck size={14} />} Finalize MOM
              </Button>
            )}
          </div>
        )}
        {editable && draft && total === 0 && <p className="w-full text-[11.5px] text-ink-subtle">Add at least one line to finalize — or make the MOM again.</p>}
      </header>

      {canMake && !final && (settings || !draft) && (
        <div className="border-b border-line/70 bg-canvas/50 px-3 py-3.5 sm:px-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-x-5">
            {format === "points" ? (
              <p className="max-w-sm text-[12px] text-ink-muted">
                <span className="font-medium text-ink">Discussion points</span> — app by app, each a short topic and what was decided. No dates. (Change the format in the series settings.)
              </p>
            ) : (
              <label className="flex flex-col gap-1 text-[12px] text-ink-muted">
                Tasks to complete by
                <DateInput value={deadline} onChange={setDeadline} clearable={false} />
              </label>
            )}
            <div className="flex flex-col gap-2 pb-0.5">
              <Switch checked={includeOpen} onChange={setIncludeOpen} label="Also list the meeting's other open tasks (carried tasks are always listed)" />
              <Switch checked={includeDone} onChange={setIncludeDone} label="List tasks already completed" />
            </div>
            <div className="flex flex-col items-stretch gap-1 sm:ml-auto sm:items-end">
              <div className="flex items-center gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
                {draft && (
                  <Button variant="secondary" size="sm" onClick={() => setSettings(false)}>
                    Cancel
                  </Button>
                )}
                <Button size="sm" onClick={make} disabled={!!busy || !deadline || (!checked && !draft)} title={!checked ? "Mark the task list done first" : undefined}>
                  {busy === "make" ? <Spinner /> : null} {draft ? "Make again" : "Make MOM"}
                </Button>
              </div>
              {!isAdmin && view.makes_left != null && <p className="text-[11.5px] text-ink-subtle">You can make it {view.makes_left} more time{view.makes_left === 1 ? "" : "s"} for this meeting.</p>}
            </div>
          </div>
          {!checked && <p className="mt-2 text-[11.5px] text-amber-700">Mark the task list done first, so the MOM has every task.</p>}
        </div>
      )}
      {!isAdmin && view.can_edit && !final && !draft && !canMake && (
        <p className="border-b border-line/70 px-3 py-3 text-[12.5px] text-ink-subtle sm:px-4">You have made this meeting&apos;s MOM twice already — ask an admin to make it again.</p>
      )}

      {busy === "make" && !draft && (
        <div className="flex items-center gap-2 px-3 py-8 text-[13px] text-ink-muted sm:px-4">
          <Spinner /> Writing the lines…
        </div>
      )}

      {draft && (
        <div className={cn("px-2 py-3 sm:px-5 sm:py-5", final ? "bg-emerald-50/40" : "bg-canvas/60")}>
          {editable && (
            <div className="mx-auto mb-3 flex max-w-3xl flex-col gap-2">
              {canMake && !settings && (
                <button type="button" onClick={() => setSettings(true)} className="self-end text-[12px] text-ink-subtle hover:text-ink hover:underline">
                  Make again with new tasks or a new date…
                </button>
              )}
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
            </div>
          )}

          <article className={cn("mx-auto max-w-3xl overflow-hidden rounded-lg border bg-surface shadow-sm", final ? "border-emerald-200" : "border-line")}>
            <div className="flex flex-col gap-1 border-b border-line/70 bg-canvas/40 px-4 py-2.5 text-[12.5px] sm:px-6">
              {isAdmin && (
                <div className="flex min-w-0 gap-2">
                  <span className="w-14 shrink-0 text-ink-subtle">To</span>
                  <span className="min-w-0 truncate text-ink-muted">
                    {draft.recipients.length ? draft.recipients.map((r) => r.name || r.email).join(", ") : "No members on this meeting — add them in the mail"}
                  </span>
                </div>
              )}
              <div className="flex min-w-0 gap-2">
                <span className="w-14 shrink-0 text-ink-subtle">Subject</span>
                <EditableText value={draft.subject} editable={editable} onSave={(v) => edit((d) => ({ ...d, subject: v }))} className="min-w-0 font-semibold text-ink" />
              </div>
            </div>

            <div className="break-words px-4 py-4 text-[13.5px] leading-relaxed text-ink sm:px-6 sm:py-5">
              <EditableText value={draft.greeting} editable={editable} onSave={(v) => edit((d) => ({ ...d, greeting: v }))} />
              <div className="mt-2">
                <EditableText value={draft.intro} editable={editable} multiline onSave={(v) => edit((d) => ({ ...d, intro: v }))} />
              </div>
              {total === 0 && <p className="mt-3 text-ink-subtle">No tasks to list.</p>}

              {draft.groups.map((g, gi) => (
                <div key={g.app ?? "all"} className={cn("mt-5", gi > 0 && "border-t border-line/70 pt-5")}>
                  {g.app && <p className="mb-1.5 text-[14.5px] font-bold text-ink underline underline-offset-4">{g.app}</p>}
                  {g.sections.map((s, si) => (
                    <div key={s.key} className={cn(s.key !== "points" && "mt-2")}>
                      {s.heading && <p className="font-semibold">{s.heading}</p>}
                      <ul className={cn("ml-4 list-disc sm:ml-5", s.key === "points" && "space-y-1.5")}>
                        {s.lines.map((l) => (
                          <li key={l.task_id || l.text} className="group">
                            <span className="inline-flex w-full max-w-full items-start gap-1">
                              <span className="min-w-0 flex-1">
                                {s.key === "points" && l.topic !== undefined && (
                                  <>
                                    <EditableText value={l.topic || "Topic"} editable={editable} className="font-semibold" onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, topic: v.replace(/:+$/, "") } : x)))} />
                                    <span className="font-semibold">: </span>
                                  </>
                                )}
                                <EditableText value={l.text} editable={editable} multiline onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, text: v } : x)))} />
                              </span>
                              {editable && (
                                <button
                                  type="button"
                                  onClick={() => mapLine(gi, si, (ls) => ls.filter((x) => x !== l))}
                                  className="mt-0.5 shrink-0 rounded p-1 text-ink-subtle opacity-60 hover:bg-canvas sm:p-0.5 sm:opacity-40 hover:text-red-600 hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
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
                </div>
              ))}

              <div className="mt-6">
                <p>Best regards,</p>
                <p className="font-semibold">{signer.name}</p>
              </div>
            </div>
          </article>
          {editable && <p className="mx-auto mt-2 max-w-3xl text-[11.5px] text-ink-subtle">Signed with the name of whoever copies or sends it.</p>}
        </div>
      )}
    </section>
  );
}
