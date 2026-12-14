import { getSupabase } from "./supabase";
import { displayName } from "./name";
import { workSeconds } from "./work-time";
import { playUrl } from "./store-listing";
import { mailReady, sendMail, MailError } from "./mail";
import { doneTasksOf, ensureStoreNotes, notesLabel, readStoreNotes, writeNotes } from "./release-notes";

/**
 * Release email: when a version is marked released, everyone on its app's release list
 * (`apps.release_mail_to`, switch `apps.release_mail_on`) gets one plain, Google-style email —
 * the exact release time, What's new (store notes), every task in it, previous version,
 * development time and team. Internal only; no link into the panel; the only button opens
 * the store. Sent once per version (`releases.mail_sent_at`, claimed by `mail_claim`), retried
 * by the store-check cron up to 3 times. Exactly the app's list, all in the To line (no Bcc); the sending
 * account (SMTP_USER) gets it only when it is on that list itself.
 */

const SITE = (process.env.PUBLIC_URL?.trim() || "https://factotasks--pf-balance-vspl.asia-southeast1.hosted.app").replace(/\/+$/, "");
const MAX_TRIES = 3;
/** "Send again" is refused this soon after a send (double clicks, two admins at once). */
export const RESEND_COOLDOWN_MS = 10 * 60_000;
/** The cron only retries versions released this recently (no old releases mailed the day email is switched on). */
const RETRY_WINDOW_MS = 24 * 3600_000;
const DAY_SEC = 9 * 3600;

export const isEmail = (s: string) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i.test(s.trim());

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const IST = "Asia/Kolkata";
const fmt = (iso: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: IST, ...o }).format(new Date(iso));
const dayOf = (iso: string) => fmt(iso, { day: "numeric", month: "short", year: "numeric" }); // 11 Dec 2026
const longDay = (iso: string) => fmt(iso, { weekday: "long", day: "numeric", month: "long", year: "numeric" }); // Thursday, 11 December 2026
const clock = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: IST, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso)); // 4:32 PM
const istKey = (iso: string) => fmt(iso, { year: "numeric", month: "2-digit", day: "2-digit" });


export interface ReleaseMailData {
  app: string;
  version: string;
  build: string | null;
  platform: "android" | "ios";
  /** The moment it was marked released (exact time). */
  markedAt: string;
  /** When it went live: the store's own time (store check) or when it was marked; a back-dated manual release is that day. */
  releasedAt: string;
  /** False when only the release DAY is known (a manual release back-dated to its planned date): no clock time is shown for it. */
  releasedExact?: boolean;
  storeUrl: string | null;
  notes: string[];
  /** "AI summary" tag, or "Reviewed by <name>" when a person saved the notes. */
  notesAi?: boolean;
  notesReviewedBy?: string | null;
  tasks: { number: number; title: string; type: string; zoho?: string[] }[];
  previous: { version: string; at: string } | null;
  workDays: number | null;
  team: string[];
  to: string[];
}

/** Everything the email needs, read in one go; null when the version isn't released. */
/** Stored notes ("• a\n• b") as plain lines. */
const noteLines = (notes: string | null | undefined) =>
  (notes ?? "")
    .split("\n")
    .map((l) => l.replace(/^\s*[-•*–]\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 8);

export async function releaseMailData(releaseId: string): Promise<ReleaseMailData | null> {
  const sb = getSupabase();
  const { data: r, error } = await sb
    .from("releases")
    .select("id, app_id, platform, version_name, build_number, status, planned_date, released_at, marked_released_at, store_notes, app:apps(name, android_package, appstore_url, release_mail_to)")
    .eq("id", releaseId)
    .maybeSingle();
  if (error) throw error;
  if (!r || r.status !== "released") return null;
  const app = (Array.isArray(r.app) ? r.app[0] : r.app) as { name: string; android_package: string | null; appstore_url: string | null; release_mail_to: string[] | null } | null;
  const markedAt = (r.marked_released_at as string | null) ?? (r.released_at as string | null) ?? new Date().toISOString();
  const [targets, prev] = await Promise.all([
    sb
      .from("task_targets")
      .select("task:tasks(id, number, title, type, status, started_at, task_assignees(user:users!task_assignees_user_id_fkey(first_name, last_name, email)))")
      .eq("release_id", releaseId)
      .not("released_at", "is", null),
    sb
      .from("releases")
      .select("version_name, marked_released_at, released_at")
      .eq("app_id", r.app_id)
      .eq("platform", r.platform)
      .eq("status", "released")
      .neq("id", releaseId)
      .lt("released_at", (r.released_at as string | null) ?? markedAt)
      .order("released_at", { ascending: false })
      .limit(1),
  ]);
  if (targets.error) throw targets.error;
  type U = { first_name: string | null; last_name: string | null; email: string };
  type T = { id: string; number: number; title: string; type: string; status: string; started_at: string | null; task_assignees: { user: U | U[] | null }[] };
  const seen = new Set<string>();
  const tasks: T[] = [];
  for (const row of targets.data ?? []) {
    const t = (Array.isArray(row.task) ? row.task[0] : row.task) as T | null;
    if (!t || t.status === "cancelled" || seen.has(t.id)) continue;
    seen.add(t.id);
    tasks.push(t);
  }
  tasks.sort((a, b) => a.number - b.number);
  // Zoho task IDs (063) in their own read: before the migration the column is missing and the email goes without them.
  const zoho = new Map<string, string[]>();
  if (tasks.length) {
    const z = await sb.from("tasks").select("id, zoho_ids").in("id", tasks.map((t) => t.id));
    if (!z.error) for (const row of (z.data ?? []) as { id: string; zoho_ids: string[] | null }[]) if (row.zoho_ids?.length) zoho.set(row.id, row.zoho_ids);
  }
  const team: string[] = [];
  for (const t of tasks)
    for (const a of t.task_assignees ?? []) {
      const u = Array.isArray(a.user) ? a.user[0] : a.user;
      const n = u ? displayName(u.first_name, u.last_name) || u.email.split("@")[0] : null;
      if (n && !team.includes(n)) team.push(n);
    }
  const firstStart = tasks.map((t) => t.started_at).filter((x): x is string => !!x).sort()[0] ?? null;
  const p = prev.data?.[0];
  return {
    app: app?.name ?? "App",
    version: r.version_name as string,
    build: (r.build_number as string | null) ?? null,
    platform: r.platform as "android" | "ios",
    markedAt,
    releasedAt: (r.released_at as string | null) ?? markedAt,
    // A manual release dated to its (past) planned day is stamped at noon IST of that day: a day, not a time.
    releasedExact: !(r.planned_date && r.released_at && Date.parse(r.released_at as string) === Date.parse(`${r.planned_date as string}T06:30:00Z`)),
    storeUrl: r.platform === "android" ? (app?.android_package ? playUrl(app.android_package) : null) : app?.appstore_url || null,
    notes: noteLines(r.store_notes as string | null),
    ...(await notesLabel(await readStoreNotes(releaseId).catch(() => null)).then((l) => ({ notesAi: l.ai, notesReviewedBy: l.reviewedBy })).catch(() => ({}))),
    tasks: tasks.map((t) => ({ number: t.number, title: t.title, type: t.type, ...(zoho.has(t.id) ? { zoho: zoho.get(t.id) } : {}) })),
    previous: p ? { version: p.version_name as string, at: ((p.released_at as string | null) ?? (p.marked_released_at as string)) } : null,
    // Up to the release day, not the moment someone marked it (a manual release is often marked days later).
    workDays: firstStart ? Math.max(1, Math.ceil(workSeconds(firstStart, (r.released_at as string | null) ?? markedAt) / DAY_SEC)) : null,
    team,
    to: recipientsOf(app?.release_mail_to),
  };
}

const STORE = { android: "Google Play", ios: "the App Store" } as const;
const PLATFORM = { android: "Android", ios: "iOS" } as const;

/**
 * The time line under the title: when the version went live (the store's own time when the store check
 * found it, not the moment the panel noticed). When only the day is known (back-dated to its planned
 * day), that day and when it was marked released.
 */
export function releasedLine(d: Pick<ReleaseMailData, "releasedAt" | "markedAt" | "releasedExact">): string {
  if (d.releasedExact !== false) return `${longDay(d.releasedAt)} · ${clock(d.releasedAt)} IST`;
  return istKey(d.releasedAt) === istKey(d.markedAt) ? `${longDay(d.releasedAt)} · marked released ${clock(d.markedAt)} IST` : `Released ${longDay(d.releasedAt)} · marked released ${dayOf(d.markedAt)}, ${clock(d.markedAt)} IST`;
}

/** Task tags: Feature / Fix / Improvement in colour, every other kind in grey. */
const TAGS: Record<string, { label: string; color: string; bg: string }> = {
  feature: { label: "Feature", color: "#137333", bg: "#ceead6" },
  bug: { label: "Fix", color: "#a50e0e", bg: "#fad2cf" },
  improvement: { label: "Improvement", color: "#174ea6", bg: "#d2e3fc" },
};
const OTHER_TAG: Record<string, string> = { design: "Design", qa: "QA", release: "Release", research: "Research", marketing: "Marketing", other: "Other" };
const tagOf = (type: string) => TAGS[type] ?? { label: OTHER_TAG[type] ?? "Other", color: "#3c4043", bg: "#e3e6ea" };
const TYPE_ORDER = ["feature", "bug", "improvement"];

/** The tasks in one list: features, fixes, improvements, then other work; by number within each. */
function ordered(d: ReleaseMailData) {
  const rank = (t: string) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : TYPE_ORDER.length);
  return [...d.tasks].sort((a, b) => rank(a.type) - rank(b.type) || a.number - b.number);
}

/** The four numbers under the title. */
function stats(d: ReleaseMailData): [string, string][] {
  return [
    ["Store", d.platform === "android" ? "Google Play" : "App Store"],
    ["Previous version", d.previous ? d.previous.version : "First release"],
    ["Working days", d.workDays ? `${d.workDays} ${d.workDays === 1 ? "day" : "days"}` : "—"],
    ["Tasks", d.tasks.length ? `${d.tasks.length} shipped` : "None"],
  ];
}

/**
 * Phone first: the email is built to fit a phone with no CSS at all (many mail apps — Gmail for non-Google
 * accounts, Outlook, Zoho Mail — ignore <style> or its media queries). The number boxes wrap 2 × 2 and the
 * Zoho rows stack by themselves (inline-blocks with max-widths); task rows and the button start in their
 * phone form. This query only switches a WIDE screen to the desktop look (ftd-d shown, ftd-m hidden).
 */
const MAIL_CSS = [
  "@media only screen and (min-width:521px){",
  ".ftd-pad{padding:28px 40px 40px!important}",
  ".ftd-title{font-size:32px!important;line-height:1.15!important;padding-top:24px!important}",
  ".ftd-stats{padding-top:22px!important}",
  ".ftd-q{width:25%!important}",
  ".ftd-qi0{margin:0 4px 0 0!important}.ftd-qi1{margin:0 4px!important}.ftd-qi2{margin:0 4px!important}.ftd-qi3{margin:0 0 0 4px!important}",
  ".ftd-notes{font-size:14px!important;line-height:1.6!important}",
  ".ftd-d{display:block!important;max-height:none!important;overflow:visible!important}",
  ".ftd-m{display:none!important}",
  ".ftd-btn{display:inline-block!important;font-size:14px!important;padding:12px 22px!important;border-radius:8px!important}",
  "}",
].join("");

/**
 * The email: subject, HTML (tables + inline styles, so every mail app shows it the same) and plain text.
 * Layout "D · Compact digest": logo row over a dark rule, "<App> <version>" and "is live on <store>" in
 * green, the time, four numbers (2 × 2 on a phone), team, What's new, one task list with type tags,
 * "Mark these done in Zoho", a dark store button with an arrow (a PNG: mail apps don't show SVG).
 */
export function renderReleaseMail(d: ReleaseMailData, opts: { test?: boolean } = {}): { subject: string; html: string; text: string } {
  const store = STORE[d.platform];
  const subject = `${opts.test ? "[Test] " : ""}${d.app} ${d.version} is live on ${PLATFORM[d.platform]}`;
  const storeName = d.platform === "android" ? "Google Play" : "App Store";
  const tasks = ordered(d);
  // "Mark these done in Zoho": one row per Zoho ID, only tasks that carry one.
  const zohoRows = tasks.flatMap((t) => (t.zoho ?? []).map((z) => ({ z, t })));
  const st = stats(d);
  // Google Sans where the mail app has it (Gmail), then each system's own UI font.
  const font = "'Google Sans',Roboto,-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Arial,sans-serif";
  const h2 = (s: string, extra = "") => `<div style="font-size:16px;line-height:1.4;font-weight:600;color:#202124">${esc(s)}${extra}</div>`;
  const notesTag = d.notesAi ? "AI summary" : d.notesReviewedBy ? `Reviewed by ${d.notesReviewedBy}` : "";
  const tag = (type: string) => {
    const t = tagOf(type);
    return `<span style="display:inline-block;font-size:11.5px;font-weight:600;line-height:18px;border-radius:4px;padding:0 7px;color:${t.color};background:${t.bg};white-space:nowrap">${t.label}</span>`;
  };
  const cell = ([k, v]: [string, string]) =>
    `<div style="background:#f1f3f4;border:1px solid #d5d9de;border-radius:10px;padding:10px 12px"><div style="font-size:12px;line-height:1.4;color:#5f6368">${esc(k)}</div><div style="margin-top:3px;font-size:16px;line-height:1.35;font-weight:600;color:#202124">${esc(v)}</div></div>`;
  // Four boxes, each half the width (2 × 2) — a phone gets that with no CSS; the wide-screen query makes
  // them a quarter each (4 across) and moves the gaps. Gaps are margins on the inner box, so no box-sizing.
  const box = (kv: [string, string], i: number) =>
    `<div class="ftd-q ftd-q${i}" style="display:inline-block;width:50%;vertical-align:top;font-size:14px;line-height:normal"><div class="ftd-qi${i}" style="margin:${["0 4px 8px 0", "0 0 8px 4px", "0 4px 0 0", "0 0 0 4px"][i]}">${cell(kv)}</div></div>`;
  const notesTagHtml = notesTag
    ? `<span style="display:inline-block;margin-left:8px;font-size:11px;font-weight:500;line-height:17px;color:#5f6368;border:1px solid #bdc1c6;border-radius:4px;padding:0 6px;vertical-align:2px">${esc(notesTag)}</span>`
    : "";

  const taskRowsDesk = tasks
    .map(
      (t) =>
        `<tr><td width="46" style="width:46px;padding:10px 14px 10px 0;border-bottom:1px solid #dadce0;font-size:14px;line-height:1.5;color:#5f6368;white-space:nowrap;vertical-align:middle">T-${t.number}</td><td style="padding:10px 14px 10px 0;border-bottom:1px solid #dadce0;font-size:14px;line-height:1.5;color:#202124;vertical-align:middle">${esc(t.title)}</td><td align="right" style="padding:10px 0;border-bottom:1px solid #dadce0;vertical-align:middle;white-space:nowrap">${tag(t.type)}</td></tr>`,
    )
    .join("");
  const taskRowsPhone = tasks
    .map(
      (t) =>
        `<div style="padding:11px 0;border-bottom:1px solid #dadce0"><div style="font-size:12.5px;line-height:18px;color:#5f6368">T-${t.number}&nbsp;&nbsp;${tag(t.type)}</div><div style="margin-top:4px;font-size:15px;line-height:1.45;color:#202124">${esc(t.title)}</div></div>`,
    )
    .join("");
  const tasksHtml = tasks.length
    ? `<div class="ftd-d" style="display:none;max-height:0;overflow:hidden;mso-hide:all"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:6px;border-top:1px solid #dadce0;mso-hide:all">${taskRowsDesk}</table></div><div class="ftd-m" style="margin-top:6px;border-top:1px solid #dadce0">${taskRowsPhone}</div>`
    : `<div style="margin-top:10px;font-size:14px;color:#5f6368">No tasks were linked to this version.</div>`;
  const zohoHtml = zohoRows.length
    ? `<tr><td style="padding-top:30px">${h2("Mark these done in Zoho")}<div style="margin-top:10px;background:#f1f3f4;border:1px solid #d5d9de;border-radius:10px;padding:4px 14px">${zohoRows
        .map(
          ({ z, t }, i) =>
            `<div style="padding:10px 0;${i < zohoRows.length - 1 ? "border-bottom:1px solid #dadce0;" : ""}font-size:0;line-height:0"><div style="display:inline-block;width:90px;vertical-align:top;font-size:14px;line-height:1.45;font-weight:700;color:#202124;white-space:nowrap">${esc(z)}</div><div style="display:inline-block;width:100%;max-width:440px;vertical-align:top;font-size:14px;line-height:1.45;color:#3c4043"><span style="color:#5f6368">T-${t.number}</span>&nbsp;&nbsp;${esc(t.title)}</div></div>`,
        )
        .join("")}</div></td></tr>`
    : "";
  const buttonHtml = d.storeUrl
    ? `<tr><td style="padding-top:30px"><a class="ftd-btn" href="${esc(d.storeUrl)}" style="display:block;text-align:center;background:#188038;border:1px solid #188038;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;line-height:20px;padding:14px 20px;border-radius:10px">Open in ${storeName}<img src="${SITE}/brand/mail-arrow.png" width="16" height="16" alt="" style="display:inline-block;width:16px;height:16px;margin-left:8px;border:0;vertical-align:-3px"></a></td></tr>`
    : "";

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><meta name="x-apple-disable-message-reformatting"><title>${esc(subject)}</title><style>${MAIL_CSS}</style></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden">${esc(releasedLine(d))}. ${d.tasks.length} ${d.tasks.length === 1 ? "task" : "tasks"} included.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff"><tr><td align="center" class="ftd-pad" style="padding:20px 20px 28px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:${font};color:#202124">
<tr><td style="padding-bottom:14px;border-bottom:2px solid #202124"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding-right:8px;vertical-align:middle"><img src="${SITE}/brand/icon-192.png" width="22" height="22" alt="" style="display:block;width:22px;height:22px;border:0;border-radius:6px"></td><td style="vertical-align:middle;font-size:14px;font-weight:600;color:#202124">FactoTasks</td></tr></table></td>
<td align="right" style="vertical-align:middle;font-size:12px;font-weight:500;letter-spacing:0.04em;text-transform:uppercase;color:#5f6368">Release</td>
</tr></table></td></tr>
<tr><td class="ftd-title" style="padding-top:20px;font-size:26px;line-height:1.2;font-weight:700;letter-spacing:-0.025em;color:#202124">${esc(`${d.app} ${d.version}`)}<br><span style="color:#1e8e3e">is live on ${esc(store)}</span></td></tr>
<tr><td style="padding-top:10px;font-size:14px;line-height:1.5;color:#5f6368">${esc(releasedLine(d))}</td></tr>
<tr><td class="ftd-stats" style="padding-top:20px;font-size:0;line-height:0">${st.map(box).join("")}</td></tr>
${d.team.length ? `<tr><td style="padding-top:12px;font-size:13.5px;line-height:1.5;color:#3c4043"><span style="color:#5f6368">Team</span>&nbsp;&nbsp;${esc(d.team.join(", "))}</td></tr>` : ""}
${d.notes.length ? `<tr><td style="padding-top:30px">${h2("What's new", notesTagHtml)}<ul class="ftd-notes" style="margin:10px 0 0;padding-left:20px;font-size:15px;line-height:1.55;color:#3c4043">${d.notes.map((n) => `<li style="margin-bottom:4px">${esc(n)}</li>`).join("")}</ul></td></tr>` : ""}
<tr><td style="padding-top:30px">${h2("Included tasks", ` <span style="font-weight:400;color:#5f6368">${d.tasks.length}</span>`)}${tasksHtml}</td></tr>
${zohoHtml}
${buttonHtml}
<tr><td style="padding-top:34px"><div style="padding-top:16px;border-top:1px solid #dadce0;font-size:12px;line-height:1.6;color:#5f6368">You are receiving this as part of the ${esc(d.app)} release list.<br>© ${fmt(d.markedAt, { year: "numeric" })} Version Systems Pvt Ltd</div></td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    `${d.app} ${d.version} is live on ${store}`,
    releasedLine(d),
    "",
    ...st.map(([k, v]) => `${k}: ${v}`),
    ...(d.team.length ? [`Team: ${d.team.join(", ")}`] : []),
    ...(d.notes.length ? ["", `What's new${notesTag ? ` (${notesTag})` : ""}`, ...d.notes.map((n) => `- ${n}`)] : []),
    "",
    `Included tasks (${d.tasks.length})`,
    ...tasks.map((t) => `  T-${t.number}  ${t.title}  [${tagOf(t.type).label}]`),
    ...(zohoRows.length ? ["", "Mark these done in Zoho", ...zohoRows.map(({ z, t }) => `  ${z}  —  T-${t.number}  ${t.title}`)] : []),
    ...(d.storeUrl ? ["", `Open in ${storeName}: ${d.storeUrl}`] : []),
    "",
    `You are receiving this as part of the ${d.app} release list.`,
    "Version Systems Pvt Ltd",
  ].join("\n");
  return { subject, html: withFont(html, font), text };
}

/** Puts the font on every styled element: mail apps that don't inherit it from the table (Outlook, some phone apps) fall back to Times / Arial. */
function withFont(html: string, font: string): string {
  return html.replace(/<(?!img\b)([a-z][a-z0-9]*)([^>]*?) style="(?!font-family)/g, `<$1$2 style="font-family:${font};`);
}

/** The app's list as sent: exactly its addresses (cleaned, no repeats) — nobody added, nobody dropped. */
export function recipientsOf(list: string[] | null | undefined): string[] {
  return [...new Set((list ?? []).map((x) => x.trim().toLowerCase()).filter(isEmail))];
}

export type SendResult = { sent: number } | { skipped: string } | { error: string };

/**
 * Sends a released version's email to its app's list, once. `force` sends again even if it went
 * already ("Send again"). Never throws: the outcome is written on the release and returned.
 */
export async function sendReleaseMail(releaseId: string, opts: { force?: boolean } = {}): Promise<SendResult> {
  if (!mailReady()) return { skipped: "Email isn't set up" };
  const sb = getSupabase();
  const { data: app } = await sb.from("releases").select("mail_sent_at, mail_tries, mail_claim, app:apps(release_mail_on, release_mail_to)").eq("id", releaseId).maybeSingle();
  if (!app) return { skipped: "Version not found" };
  const a = (Array.isArray(app.app) ? app.app[0] : app.app) as { release_mail_on: boolean; release_mail_to: string[] | null } | null;
  if (!opts.force && (app.mail_sent_at || !a?.release_mail_on)) return { skipped: app.mail_sent_at ? "Already sent" : "Release emails are off for this app" };
  if (!recipientsOf(a?.release_mail_to).length) return { skipped: "Nobody is on this app's release list" };
  if (opts.force && app.mail_sent_at && Date.now() - Date.parse(app.mail_sent_at as string) < RESEND_COOLDOWN_MS) {
    return { skipped: "It was sent a few minutes ago. Wait 10 minutes before sending it again" };
  }
  // Everything slow happens BEFORE the claim (notes may need the AI, then the reads), so a claim is held
  // only around the SMTP send itself: a server stopped while writing notes leaves no claim behind and
  // the cron still retries it. "What's new" is written once, at release: only the FIRST email may still
  // write it (a retry when the release step was cut short); "Send again" never does, so notes someone
  // cleared stay cleared.
  let d: ReleaseMailData;
  try {
    if (!opts.force && !app.mail_sent_at) await ensureStoreNotes(releaseId).catch((e) => console.error("[release-mail] notes:", e));
    const data = await releaseMailData(releaseId);
    if (!data) return { skipped: "This version isn't released" };
    d = data;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  // Claim — the one guard every sender passes, in the database, so two instances, the cron and a
  // manual mark can never both send: the row is taken only while nobody holds it and (automatic
  // sends) nothing was sent. A claim that was never let go means a send whose outcome is unknown
  // (the server stopped mid-send): automatic sends never take it over; only "Send again" by an
  // admin may, and only after 10 minutes — and never within 10 minutes of a recorded send, checked
  // in the same statement (two admins pressing Send again at once send it once).
  const cutoff = new Date(Date.now() - RESEND_COOLDOWN_MS).toISOString();
  let claim = sb.from("releases").update({ mail_claim: new Date().toISOString() }).eq("id", releaseId);
  claim = opts.force
    ? claim.or(`and(mail_claim.is.null,or(mail_sent_at.is.null,mail_sent_at.lt."${cutoff}")),and(mail_claim.lt."${cutoff}",or(mail_sent_at.is.null,mail_sent_at.lt."${cutoff}"))`)
    : claim.is("mail_claim", null).is("mail_sent_at", null).lt("mail_tries", MAX_TRIES);
  const { data: got, error: claimErr } = await claim.select("id");
  if (claimErr) return { error: claimErr.message };
  if (!got?.length) return { skipped: app.mail_claim ? "It is being sent, or a send was cut off. Check an inbox before using Send again" : opts.force ? "It was sent a few minutes ago. Wait 10 minutes before sending it again" : "Already sent" };
  try {
    await sendMail({ to: d.to, ...renderReleaseMail(d) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const maybeSent = e instanceof MailError && e.maybeSent;
    const giveUp = maybeSent || (e instanceof MailError && !e.retry);
    await sb
      .from("releases")
      .update({ mail_tries: giveUp ? MAX_TRIES : (app.mail_tries ?? 0) + 1, mail_error: msg.slice(0, 500), mail_claim: null })
      .eq("id", releaseId);
    console.error("[release-mail]", releaseId, msg);
    return { error: msg };
  }
  // Sent: record it. A failed write is tried again; if it never lands the claim stays held, so
  // nothing automatic sends it a second time (the status then reads "cut off").
  const at = new Date().toISOString();
  for (let i = 0; i < 4; i++) {
    const { error } = await sb.from("releases").update({ mail_sent_at: at, mail_sent_to: d.to.length, mail_error: null, mail_tries: 0, mail_claim: null }).eq("id", releaseId);
    if (!error) return { sent: d.to.length };
    await new Promise((r) => setTimeout(r, 500 * (i + 1)));
  }
  console.error("[release-mail]", releaseId, "sent, but couldn't record it");
  return { sent: d.to.length };
}

/** A test email to one person, built from the app's newest released version (or a short sample). */
export async function sendTestMail(appId: string, to: string): Promise<SendResult> {
  if (!mailReady()) return { error: "Email isn't set up yet: the sending account and its App Password are needed first" };
  const sb = getSupabase();
  const { data: rel } = await sb.from("releases").select("id").eq("app_id", appId).eq("status", "released").order("released_at", { ascending: false }).limit(1);
  let d = rel?.[0] ? await releaseMailData(rel[0].id as string) : null;
  if (!d) {
    const { data: app } = await sb.from("apps").select("name, has_android").eq("id", appId).maybeSingle();
    const now = new Date().toISOString();
    d = { app: (app?.name as string) ?? "App", version: "1.0.0", build: null, platform: app?.has_android === false ? "ios" : "android", markedAt: now, releasedAt: now, storeUrl: null, notes: ["This is how the release email will look."], tasks: [], previous: null, workDays: null, team: [], to: [] };
  }
  // A version without notes shows the notes it would get (written for the preview, not saved).
  if (!d.notes.length && d.tasks.length) {
    const tasks = rel?.[0] ? await doneTasksOf(rel[0].id as string).catch(() => []) : [];
    const { notes, ai } = tasks.length ? await writeNotes(d.app, d.platform, tasks).catch(() => ({ notes: "", ai: false })) : { notes: "", ai: false };
    d = { ...d, notes: noteLines(notes), notesAi: ai, notesReviewedBy: null };
  }
  try {
    await sendMail({ to: [to], ...renderReleaseMail(d, { test: true }) });
    return { sent: 1 };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** Cron: released versions whose email hasn't gone (a failed or missed send), newest first, within the time left. */
export async function retryReleaseMails(deadline: number): Promise<number> {
  if (!mailReady()) return 0;
  const since = new Date(Date.now() - RETRY_WINDOW_MS).toISOString();
  const { data, error } = await getSupabase()
    .from("releases")
    // Only apps that send: versions of apps with emails off or an empty list are skipped without a try,
    // so they would otherwise take the 5 slots on every run and starve a real failure.
    .select("id, apps!inner(release_mail_on, release_mail_to)")
    .eq("status", "released")
    .eq("apps.release_mail_on", true)
    .is("mail_sent_at", null)
    .is("mail_claim", null)
    .lt("mail_tries", MAX_TRIES)
    .gte("marked_released_at", since)
    .order("marked_released_at", { ascending: false })
    .limit(25);
  if (error) {
    // Without migration 062 the columns don't exist: nothing to retry.
    if (/mail_sent_at|mail_tries|column/.test(error.message)) return 0;
    throw error;
  }
  let sent = 0;
  const due = ((data ?? []) as { id: string; apps: { release_mail_to: string[] | null } | { release_mail_to: string[] | null }[] | null }[])
    .filter((r) => recipientsOf((Array.isArray(r.apps) ? r.apps[0] : r.apps)?.release_mail_to).length)
    .slice(0, 5);
  for (const r of due) {
    // Notes (AI) + reads + SMTP can take ~100 s: start one only with that much time left.
    if (Date.now() > deadline - 110_000) break;
    const out = await sendReleaseMail(r.id as string);
    if ("sent" in out) sent++;
  }
  return sent;
}
