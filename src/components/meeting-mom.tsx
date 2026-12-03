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

/** Who signs the mail: the person sending it (their own name, job title and email). */
export interface MomSigner {
  name: string;
  title?: string | null;
  email?: string | null;
}

export function signerOf(me: Me | null, fallback: string): MomSigner {
  const name = [me?.first_name, me?.last_name].filter(Boolean).join(" ").trim();
  return name ? { name, title: me?.title ?? null, email: me?.email ?? null } : { name: fallback };
}

/** The mail as HTML (pastes into Gmail with headings, bullets and a bold signature) and as plain text. */
export function renderMom(d: MomDraft, signer: MomSigner): { html: string; text: string } {
  const html: string[] = [
    `<p>${esc(d.greeting)}</p>`,
    `<p>${esc(d.intro)}</p>`,
  ];
  const text: string[] = [d.greeting, "", d.intro, ""];
  for (const g of d.groups) {
    if (g.app) {
      html.push(`<p style="margin:18px 0 6px;font-size:15px"><b><u>${esc(g.app)}</u></b></p>`);
      text.push(g.app.toUpperCase(), "");
    }
    for (const s of g.sections) {
      if (!s.lines.length) continue;
      if (s.key === "points") {
        // "Topic: what was decided / will be done", one paragraph each.
        html.push(s.lines.map((l) => `<p style="margin:0 0 10px">${l.topic ? `<b>${esc(l.topic)}:</b> ` : ""}${esc(l.text)}</p>`).join(""));
        for (const l of s.lines) text.push(`${l.topic ? `${l.topic}: ` : ""}${l.text}`, "");
        continue;
      }
      html.push(
        `<p style="margin:10px 0 2px"><b>${esc(s.heading)}</b></p><ul style="margin:0 0 6px;padding-left:22px">${s.lines.map((l) => `<li>${esc(l.text)}</li>`).join("")}</ul>`,
      );
      text.push(s.heading, ...s.lines.map((l) => `• ${l.text}`), "");
    }
  }
  const sig = [`<b>${esc(signer.name)}</b>`, signer.title ? esc(signer.title) : "", signer.email ? `<a href="mailto:${esc(signer.email)}" style="color:#1a73e8">${esc(signer.email)}</a>` : ""].filter(Boolean);
  html.push(`<p style="margin-top:18px">Best regards,<br>${sig.join("<br>")}</p>`);
  text.push("Best regards,", signer.name, ...(signer.title ? [signer.title] : []), ...(signer.email ? [signer.email] : []));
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
  const [settings, setSettings] = useState(isAdmin && !view.draft);
  const final = view.status === "final";
  // Admins, and the members picked to edit the MOM: edit and finalize a draft. Making and unfinalizing stay with admins.
  const editable = (isAdmin || !!view.can_edit) && !final;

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
    mutate(url, { mom: { ...r.data.mom, can_edit: view.can_edit } });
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

  // Signed by whoever is looking at it (and so sends it): their own name, title and email.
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
    <section className="overflow-hidden rounded-xl border border-line bg-surface">
      <header className="flex flex-col gap-2 border-b border-line/80 px-3 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-4">
        <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
          <IconFile
            size={15}
            className="mt-0.5 shrink-0 text-ink-muted sm:mt-0"
          />
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold text-ink">
              MOM <span className="font-normal text-ink-subtle">(minutes of the meeting)</span>
              {final ? (
                <Badge tone="success">Final</Badge>
              ) : draft ? (
                <Badge tone="warning">Draft</Badge>
              ) : null}
            </h2>
            <p className="text-[12px] text-ink-subtle">
              {final ? (
                <>
                  Finalized{view.finalized_by ? ` by ${view.finalized_by}` : ""}
                  {view.finalized_at && (
                    <>
                      {" "}
                      · <When iso={view.finalized_at} />
                    </>
                  )}
                </>
              ) : draft ? (
                dirty ? (
                  "Unsaved changes"
                ) : (
                  "Click any line to edit it. Finalize the MOM when it's right — then everyone on the meeting sees it."
                )
              ) : (
                `Made from the ${checked ? "checked " : ""}tasks of ${title}.`
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {draft && rendered && (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={async () =>
                  (await copyText(draft.subject))
                    ? toast("Subject copied")
                    : toast("Couldn't copy", "error")
                }
              >
                Copy subject
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={async () =>
                  (await copyRich(rendered.html, rendered.text))
                    ? toast("Mail copied — paste it into the mail body")
                    : toast("Couldn't copy", "error")
                }
              >
                Copy mail
              </Button>
              {isAdmin && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={sendByMail}
                  title={onPhone ? "A new mail in the Gmail app with the people, subject and text filled in" : "A new Gmail message with the people, subject and text filled in"}
                >
                  <IconSend size={13} /> {onPhone ? "Open in Gmail app" : "Open in Gmail"}
                </Button>
              )}
            </>
          )}
          {isAdmin && final && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                act(
                  { action: "unfinalize" },
                  "final",
                  "Back to draft — edit and finalize again",
                )
              }
              disabled={!!busy}
            >
              {busy === "final" ? <Spinner /> : <IconLock size={13} />}{" "}
              Unfinalize MOM
            </Button>
          )}
          {isAdmin && editable && draft && (
            <Button variant="danger" size="sm" onClick={discard} disabled={!!busy} title="Remove this draft">
              <IconTrash size={13} /> Discard draft
            </Button>
          )}
          {editable && draft && (
            <>
              {dirty && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={saveEdits}
                  disabled={!!busy}
                >
                  {busy === "save" ? <Spinner /> : null} Save changes
                </Button>
              )}
              <Button
                size="sm"
                onClick={finalize}
                disabled={!!busy || total === 0}
              >
                {busy === "final" ? <Spinner /> : <IconCheck size={14} />}{" "}
                Finalize MOM
              </Button>
            </>
          )}
        </div>
        {editable && draft && total === 0 && <p className="w-full text-[11.5px] text-ink-subtle">Add at least one task line to finalize — or make the MOM again.</p>}
      </header>

      {isAdmin && !final && (settings || !draft) && (
        <div className="flex flex-col gap-3 border-b border-line/70 bg-canvas/50 px-3 py-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-x-4 sm:px-4">
          {view.template === "points" ? (
            <p className="max-w-xs text-[12px] text-ink-subtle">Discussion points format (set in the series): app by app, each as a topic and what was decided — no dates.</p>
          ) : (
            <label className="flex flex-col gap-1 text-[12px] text-ink-muted">
              Tasks to complete by
              <DateInput
                value={deadline}
                onChange={setDeadline}
                clearable={false}
              />
            </label>
          )}
          <div className="flex flex-col gap-2 pb-0.5">
            <Switch
              checked={includeOpen}
              onChange={setIncludeOpen}
              label="Also list the meeting's other open tasks (carried tasks are always listed)"
            />
            <Switch
              checked={includeDone}
              onChange={setIncludeDone}
              label="List tasks already completed"
            />
          </div>
          <div className="flex items-center gap-2 sm:ml-auto [&>*]:flex-1 sm:[&>*]:flex-none">
            {draft && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setSettings(false)}
              >
                Cancel
              </Button>
            )}
            <Button
              size="sm"
              onClick={make}
              disabled={!!busy || !deadline || (!checked && !draft)}
              title={!checked ? "Mark the task list done first" : undefined}
            >
              {busy === "make" ? <Spinner /> : null}{" "}
              {draft ? "Make again" : "Make MOM"}
            </Button>
          </div>
          {!checked && (
            <p className="w-full text-[11.5px] text-amber-700">
              Mark the task list done first, so the MOM has every task.
            </p>
          )}
        </div>
      )}

      {busy === "make" && !draft && (
        <div className="flex items-center gap-2 px-3 py-8 text-[13px] text-ink-muted sm:px-4">
          <Spinner /> Writing the lines…
        </div>
      )}

      {draft && (
        <div className="break-words px-3 py-4 text-[13.5px] leading-relaxed text-ink sm:px-4">
          {isAdmin && editable && !settings && (
            <div className="-mt-1 mb-3 flex justify-end">
              <button
                type="button"
                onClick={() => setSettings(true)}
                className="text-[12px] text-ink-subtle hover:text-ink hover:underline"
              >
                Make again with new tasks or a new date…
              </button>
            </div>
          )}
          {isAdmin && editable && !checked && (
            <p className="mb-3 flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
              <IconAlert size={13} className="mt-0.5 shrink-0" /> The task list
              is open again. Add what was missed, mark it done, then make the
              MOM again.
            </p>
          )}
          {editable && draft.warning && (
            <p className="mb-3 flex items-start gap-1.5 rounded-md bg-amber-50 px-2.5 py-1.5 text-[12px] text-amber-800">
              <IconAlert size={13} className="mt-0.5 shrink-0" />{" "}
              {draft.warning}
            </p>
          )}
          <div className="mb-3 border-b border-line/70 pb-2 text-[12.5px]">
            {isAdmin && (
              <div className="truncate">
                <span className="text-ink-subtle">To </span>
                {draft.recipients.length ? (
                  draft.recipients.map((r) => r.name || r.email).join(", ")
                ) : (
                  <span className="text-ink-subtle">
                    no members on this meeting — add them in the mail
                  </span>
                )}
              </div>
            )}
            <div className="flex min-w-0 gap-1">
              <span className="shrink-0 text-ink-subtle">Subject </span>
              <EditableText
                value={draft.subject}
                editable={editable}
                onSave={(v) => edit((d) => ({ ...d, subject: v }))}
                className="font-semibold"
              />
            </div>
          </div>
          <EditableText
            value={draft.greeting}
            editable={editable}
            onSave={(v) => edit((d) => ({ ...d, greeting: v }))}
          />
          <div className="mt-2">
            <EditableText
              value={draft.intro}
              editable={editable}
              multiline
              onSave={(v) => edit((d) => ({ ...d, intro: v }))}
            />
          </div>
          {total === 0 && (
            <p className="mt-3 text-ink-subtle">No tasks to list.</p>
          )}
          {draft.groups.map((g, gi) => (
            <div key={g.app ?? "all"} className="mt-3">
              {g.app && <p className="mt-5 text-[14.5px] font-bold underline">{g.app}</p>}
              {g.sections.map((s, si) => s.key === "points" ? (
                <div key={s.key} className="mt-2 flex flex-col gap-2.5">
                  {s.lines.map((l) => (
                    <div key={l.task_id || l.text} className="group flex items-start gap-1">
                      <p className="min-w-0 flex-1">
                        {l.topic !== undefined && (
                          <>
                            <EditableText
                              value={l.topic || "Topic"}
                              editable={editable}
                              className="font-semibold"
                              onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, topic: v.replace(/:+$/, "") } : x)))}
                            />
                            <span className="font-semibold">: </span>
                          </>
                        )}
                        <EditableText
                          value={l.text}
                          editable={editable}
                          multiline
                          onSave={(v) => mapLine(gi, si, (ls) => ls.map((x) => (x === l ? { ...x, text: v } : x)))}
                        />
                      </p>
                      {editable && (
                        <button
                          type="button"
                          onClick={() => mapLine(gi, si, (ls) => ls.filter((x) => x !== l))}
                          className="mt-0.5 shrink-0 rounded p-1 text-ink-subtle opacity-60 hover:bg-canvas sm:p-0.5 sm:opacity-40 hover:text-red-600 hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
                          aria-label="Leave this point out"
                          title="Leave this point out"
                        >
                          <IconX size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div key={s.key} className="mt-2">
                  <p className="font-semibold">{s.heading}</p>
                  <ul className="ml-4 list-disc sm:ml-5">
                    {s.lines.map((l) => (
                      <li key={l.task_id || l.text} className="group">
                        <span className="inline-flex w-full max-w-full items-start gap-1">
                          <span className="min-w-0 flex-1">
                            <EditableText
                              value={l.text}
                              editable={editable}
                              multiline
                              onSave={(v) =>
                                mapLine(gi, si, (ls) =>
                                  ls.map((x) =>
                                    x === l ? { ...x, text: v } : x,
                                  ),
                                )
                              }
                            />
                          </span>
                          {editable && (
                            <button
                              type="button"
                              onClick={() =>
                                mapLine(gi, si, (ls) =>
                                  ls.filter((x) => x !== l),
                                )
                              }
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
          <div className="mt-5">
            <p>Best regards,</p>
            <p className="font-semibold">{signer.name}</p>
            {signer.title && <p className="text-ink-muted">{signer.title}</p>}
            {signer.email && <p className="text-brand-700">{signer.email}</p>}
            <p className="mt-1 text-[11.5px] text-ink-subtle">Signed with your own name — each person who sends the MOM signs it as themselves.</p>
          </div>
        </div>
      )}
    </section>
  );
}
