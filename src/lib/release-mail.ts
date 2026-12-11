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

const GROUPS: { name: string; types: string[] }[] = [
  { name: "Features", types: ["feature"] },
  { name: "Fixes", types: ["bug"] },
  { name: "Improvements", types: ["improvement"] },
  { name: "Other work", types: ["design", "qa", "release", "research", "marketing", "other"] },
];

export interface ReleaseMailData {
  app: string;
  version: string;
  build: string | null;
  platform: "android" | "ios";
  /** The moment it was marked released (exact time). */
  markedAt: string;
  /** The release day (may be back-dated). */
  releasedAt: string;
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
    .select("id, app_id, platform, version_name, build_number, status, released_at, marked_released_at, store_notes, app:apps(name, android_package, appstore_url, release_mail_to)")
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
    storeUrl: r.platform === "android" ? (app?.android_package ? playUrl(app.android_package) : null) : app?.appstore_url || null,
    notes: noteLines(r.store_notes as string | null),
    ...(await notesLabel(await readStoreNotes(releaseId).catch(() => null)).then((l) => ({ notesAi: l.ai, notesReviewedBy: l.reviewedBy })).catch(() => ({}))),
    tasks: tasks.map((t) => ({ number: t.number, title: t.title, type: t.type, ...(zoho.has(t.id) ? { zoho: zoho.get(t.id) } : {}) })),
    previous: p ? { version: p.version_name as string, at: ((p.released_at as string | null) ?? (p.marked_released_at as string)) } : null,
    workDays: firstStart ? Math.max(1, Math.ceil(workSeconds(firstStart, markedAt) / DAY_SEC)) : null,
    team,
    to: recipientsOf(app?.release_mail_to),
  };
}

const STORE = { android: "Google Play", ios: "the App Store" } as const;
const PLATFORM = { android: "Android", ios: "iOS" } as const;

/** The release time line: the exact moment; a back-dated release names both days. */
function releasedLine(d: ReleaseMailData): string {
  const backdated = istKey(d.releasedAt) !== istKey(d.markedAt);
  return backdated ? `Released on ${longDay(d.releasedAt)} (marked released on ${dayOf(d.markedAt)} at ${clock(d.markedAt)} IST).` : `Released on ${longDay(d.markedAt)} at ${clock(d.markedAt)} IST.`;
}

function grouped(d: ReleaseMailData) {
  return GROUPS.map((g) => ({ name: g.name, rows: d.tasks.filter((t) => g.types.includes(t.type) || (g.name === "Other work" && !GROUPS.some((x) => x.types.includes(t.type)))) })).filter((g) => g.rows.length);
}

function facts(d: ReleaseMailData): [string, string][] {
  return [
    ["Platform", PLATFORM[d.platform] + (d.build ? ` (build ${d.build})` : "")],
    ...(d.previous ? ([["Previous version", `${d.previous.version}, released ${dayOf(d.previous.at)}`]] as [string, string][]) : []),
    ...(d.workDays ? ([["Development", `${d.workDays} working ${d.workDays === 1 ? "day" : "days"}`]] as [string, string][]) : []),
    ...(d.team.length ? ([["Team", d.team.join(", ")]] as [string, string][]) : []),
  ];
}

/** "What's new" with its small grey tag: AI summary, or Reviewed by <name>. */
function notesHead(d: ReleaseMailData): string {
  const tag = d.notesAi ? "AI summary" : d.notesReviewedBy ? `Reviewed by ${d.notesReviewedBy}` : "";
  return `<div style="font-size:15px;font-weight:600;color:#202124">What's new${tag ? `<span style="display:inline-block;margin-left:8px;font-size:11px;font-weight:500;line-height:16px;color:#5f6368;border:1px solid #dadce0;border-radius:4px;padding:0 6px;vertical-align:2px">${esc(tag)}</span>` : ""}</div>`;
}

/**
 * The email: subject, HTML (tables + inline styles, so every mail app shows it the same) and plain text.
 * Top: a thin green line, the logo, then "<App> <version> is live on <store>" and the exact time —
 * no pictures to load beyond the small logo, no animation.
 */
export function renderReleaseMail(d: ReleaseMailData, opts: { test?: boolean } = {}): { subject: string; html: string; text: string } {
  const title = `${d.app} ${d.version} is live on ${STORE[d.platform]}`;
  const subject = `${opts.test ? "[Test] " : ""}${d.app} ${d.version} is live on ${PLATFORM[d.platform]}`;
  const groups = grouped(d);
  // "Mark these done in Zoho": one row per Zoho ID, only tasks that carry one.
  const zohoRows = d.tasks.flatMap((t) => (t.zoho ?? []).map((z) => ({ z, t })));
  const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
  const rule = `<tr><td style="padding:28px 0"><div style="height:1px;line-height:1px;background:#e8eaed">&nbsp;</div></td></tr>`;
  const h2 = (s: string) => `<div style="font-size:15px;font-weight:600;color:#202124">${esc(s)}</div>`;

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden">${esc(releasedLine(d))} ${d.tasks.length} ${d.tasks.length === 1 ? "task" : "tasks"} included.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff"><tr><td align="center" style="padding:36px 20px 40px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:${font};color:#202124">
<tr><td style="padding:0 0 24px"><div style="height:4px;line-height:4px;font-size:0;background:#1e8e3e;border-radius:2px">&nbsp;</div></td></tr>
<tr><td style="padding:0 0 28px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="padding-right:8px;vertical-align:middle"><img src="${SITE}/brand/icon-192.png" width="24" height="24" alt="" style="display:block;border:0;border-radius:6px"></td>
<td style="vertical-align:middle;font-size:15px;color:#5f6368">FactoTasks</td></tr></table></td></tr>
<tr><td style="font-size:24px;line-height:1.35;font-weight:500;color:#202124">${esc(title)}</td></tr>
<tr><td style="padding-top:8px;font-size:14px;line-height:1.6;color:#5f6368">${esc(releasedLine(d))}</td></tr>
${
  d.notes.length
    ? `${rule}<tr><td>${notesHead(d)}<ul style="margin:10px 0 0;padding-left:20px;font-size:14px;line-height:1.75;color:#3c4043">${d.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></td></tr>`
    : ""
}
${rule}<tr><td>${h2(`Included tasks (${d.tasks.length})`)}${
    groups.length
      ? groups
          .map(
            (g) =>
              `<div style="margin-top:16px;font-size:13px;color:#5f6368">${esc(g.name)}</div><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${g.rows
                .map((t) => `<tr><td width="58" style="padding:5px 0;font-size:14px;line-height:1.5;color:#80868b;vertical-align:top;white-space:nowrap">T-${t.number}</td><td style="padding:5px 0;font-size:14px;line-height:1.5;color:#3c4043;vertical-align:top">${esc(t.title)}</td></tr>`)
                .join("")}</table>`,
          )
          .join("")
      : `<div style="margin-top:10px;font-size:14px;color:#5f6368">No tasks were linked to this version.</div>`
  }</td></tr>
${
  zohoRows.length
    ? `${rule}<tr><td>${h2("Mark these done in Zoho")}<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:12px;border-collapse:collapse"><tr><td style="padding:6px 16px 6px 0;font-size:12px;color:#5f6368;border-bottom:1px solid #e8eaed;white-space:nowrap">Zoho task</td><td style="padding:6px 0;font-size:12px;color:#5f6368;border-bottom:1px solid #e8eaed">Panel task</td></tr>${zohoRows
        .map(({ z, t }) => `<tr><td style="padding:7px 16px 7px 0;font-size:14px;line-height:1.5;font-weight:600;color:#202124;vertical-align:top;white-space:nowrap;border-bottom:1px solid #f1f3f4">${esc(z)}</td><td style="padding:7px 0;font-size:14px;line-height:1.5;color:#3c4043;vertical-align:top;border-bottom:1px solid #f1f3f4"><span style="color:#80868b">T-${t.number}</span>&nbsp; ${esc(t.title)}</td></tr>`)
        .join("")}</table></td></tr>`
    : ""
}
${rule}<tr><td><table role="presentation" cellpadding="0" cellspacing="0" border="0">${facts(d)
    .map(([k, v]) => `<tr><td style="padding:3px 28px 3px 0;font-size:14px;line-height:1.5;color:#5f6368;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:3px 0;font-size:14px;line-height:1.5;color:#202124;vertical-align:top">${esc(v)}</td></tr>`)
    .join("")}</table></td></tr>
${
  d.storeUrl
    ? `<tr><td style="padding-top:30px"><a href="${esc(d.storeUrl)}" style="display:inline-block;background:#1a73e8;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:10px 22px;border-radius:4px">Open in ${d.platform === "android" ? "Google Play" : "App Store"}</a></td></tr>`
    : ""
}
<tr><td style="padding-top:40px;font-size:12px;line-height:1.6;color:#80868b">You are receiving this as part of the ${esc(d.app)} release list.<br>© ${fmt(d.markedAt, { year: "numeric" })} Version Systems Pvt Ltd</td></tr>
</table></td></tr></table></body></html>`;

  const text = [
    title,
    releasedLine(d),
    ...(d.notes.length ? ["", "What's new", ...d.notes.map((n) => `- ${n}`)] : []),
    "",
    `Included tasks (${d.tasks.length})`,
    ...groups.flatMap((g) => ["", g.name, ...g.rows.map((t) => `  T-${t.number}  ${t.title}`)]),
    ...(zohoRows.length ? ["", "Mark these done in Zoho", ...zohoRows.map(({ z, t }) => `  ${z}  —  T-${t.number}  ${t.title}`)] : []),
    "",
    ...facts(d).map(([k, v]) => `${k}: ${v}`),
    ...(d.storeUrl ? ["", `Open in ${d.platform === "android" ? "Google Play" : "App Store"}: ${d.storeUrl}`] : []),
    "",
    `You are receiving this as part of the ${d.app} release list.`,
    "Version Systems Pvt Ltd",
  ].join("\n");
  return { subject, html, text };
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
  // Claim — the one guard every sender passes, in the database, so two instances, the cron and a
  // manual mark can never both send: the row is taken only while nobody holds it and (automatic
  // sends) nothing was sent. A claim that was never let go means a send whose outcome is unknown
  // (the server stopped mid-send): automatic sends never take it over; only "Send again" by an
  // admin may, and only after 10 minutes.
  let claim = sb.from("releases").update({ mail_claim: new Date().toISOString() }).eq("id", releaseId);
  claim = opts.force
    ? claim.or(`mail_claim.is.null,mail_claim.lt.${new Date(Date.now() - RESEND_COOLDOWN_MS).toISOString()}`)
    : claim.is("mail_claim", null).is("mail_sent_at", null).lt("mail_tries", MAX_TRIES);
  const { data: got, error: claimErr } = await claim.select("id");
  if (claimErr) return { error: claimErr.message };
  if (!got?.length) return { skipped: app.mail_claim ? "It is being sent, or a send was cut off. Check an inbox before using Send again" : "Already sent" };
  let d: ReleaseMailData;
  try {
    // "What's new" is written once, at release: only the FIRST email may still write it (a retry when
    // the release step was cut short). "Send again" never does, so notes someone cleared stay cleared.
    if (!opts.force && !app.mail_sent_at) await ensureStoreNotes(releaseId).catch((e) => console.error("[release-mail] notes:", e));
    const data = await releaseMailData(releaseId);
    if (!data) {
      await sb.from("releases").update({ mail_claim: null }).eq("id", releaseId);
      return { skipped: "This version isn't released" };
    }
    d = data;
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
    .select("id")
    .eq("status", "released")
    .is("mail_sent_at", null)
    .is("mail_claim", null)
    .lt("mail_tries", MAX_TRIES)
    .gte("marked_released_at", since)
    .order("marked_released_at", { ascending: false })
    .limit(5);
  if (error) {
    // Without migration 062 the columns don't exist: nothing to retry.
    if (/mail_sent_at|mail_tries|column/.test(error.message)) return 0;
    throw error;
  }
  let sent = 0;
  for (const r of data ?? []) {
    if (Date.now() > deadline - 35_000) break;
    const out = await sendReleaseMail(r.id as string);
    if ("sent" in out) sent++;
  }
  return sent;
}
