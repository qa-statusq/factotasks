import { generateJson, modelOrder, GeminiError, type GeminiPart, type GenerateOptions } from "@/lib/gemini";
import { LANGUAGE } from "@/lib/transcript/language";
import { parseHead, extractOpus } from "@/lib/transcript/webm-opus";
import { muxOggOpus, makeOpusHead, isOpusHead } from "@/lib/transcript/ogg";
import { LIMITS, TASK_TYPES, type TaskType } from "@/lib/domain";
import { matchPeople, trailingOwners } from "@/lib/person-match";
import { likelyTask } from "@/lib/action-match";
import { ZOHO_MAX, zohoIdOf, zohoIdsIn } from "./zoho";

/**
 * Tasks spoken (or pasted as rough notes) inside a meeting, turned into clean task drafts for the
 * person to check before anything is created; and the "Fix wording" of one typed task.
 * The AI only words what was said: it never adds a detail, a person or a date.
 */

export interface TaskDraft {
  title: string;
  description: string;
  /** What was said for this task, in the speaker's own words (to check the meaning wasn't lost). */
  heard: string;
  /** Everyone the task was clearly given to — names exactly from the people list (often several). */
  owners: string[];
  /** An app name exactly from the app list, when the task is clearly about one app. */
  app: string | null;
  /** YYYY-MM-DD when a deadline was said. */
  due: string | null;
  /** Zoho task IDs said or written for this task ("Zoho FH-T245"). */
  zoho_ids?: string[];
  /** What kind of work it is (feature, bug, …). */
  type: TaskType;
  /**
   * "app": work on the app itself that ships in its next release (per platform, release-tracked);
   * "general": everything else — research, testing, design, documents… (an app is then only its topic).
   */
  kind: "app" | "general";
}

export interface DraftContext {
  people: string[];
  apps: string[];
  /** Today in India, YYYY-MM-DD, with its weekday (to turn "Friday" into a date). */
  today: string;
  meetingTitle: string;
}

/** Longest dictation (the browser stops at 10 minutes; a little slack for the container). */
export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
export const MAX_NOTES_CHARS = 12_000;
const MAX_DRAFTS = 40;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Plain-English task wording: the same rules for spoken tasks, notes and "Fix wording". */
const WORDING = [
  "Keep the MEANING exactly. Translate what was meant, not word by word. Never add a detail, reason, step, person, app or date that was not said, and never drop a concrete detail that was said.",
  "Keep the team's own terms exactly: screen, report, module, feature and app names, product words (KBY, MiniFASNet, punch, liveness…), numbers, versions and prices.",
  "Clear, professional, plain English that the whole team understands in ONE read — complete sentences, neutral tone, correct grammar and spelling. No filler words, no formal or fancy words (never \"facilitate\", \"leverage\", \"streamline\", \"ensure\", \"robust\", \"seamless\", \"utilise\", \"comprehensive\").",
  "title: one clear line of about 8-14 words, starting with a verb (\"Add\", \"Fix\", \"Show\", \"Check\", \"Remove\", \"Change\", \"Finalise\", \"Discuss\") and naming what AND where (the screen, report, module or feature), so it is understood without opening the task. No full stop at the end. Do NOT start it with a person's name or an app name.",
  "description: 2-4 short sentences, each ending with a full stop, that someone who was not there understands in one read: what exactly has to be done or changed, where, the reason or condition, and the expected result or who provides what. Use only details that were said or written — slightly detailed, never padded or guessed. Empty only when nothing beyond the title was given. No greetings, no \"as discussed\".",
  "No emojis, no markdown, no status words.",
];

/** How the AI picks the task type (the form's Type list). */
const TYPE_RULE = `type: exactly one of ${TASK_TYPES.join(", ")} — feature = a new screen, option or function; bug = something broken or wrong that must be fixed; improvement = change or speed up something that already works; design = UI/UX design or mockups; qa = testing or checking; release = making a build, publishing, store upload; research = compare, explore, find out, decide; marketing = store listing, promo video, posts, content; other = none of these.`;
const isType = (v: unknown): v is TaskType => typeof v === "string" && (TASK_TYPES as readonly string[]).includes(v);

const SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          heard: { type: "string" },
          owners: { type: "array", items: { type: "string" } },
          app: { type: "string", nullable: true },
          due: { type: "string", nullable: true },
          zoho_ids: { type: "array", items: { type: "string" } },
          type: { type: "string", enum: [...TASK_TYPES] },
          kind: { type: "string", enum: ["app", "general"] },
        },
        required: ["title", "description", "heard", "owners", "app", "due", "zoho_ids", "type", "kind"],
      },
    },
  },
  required: ["tasks"],
};

function system(ctx: DraftContext, from: "audio" | "notes"): string {
  const wd = WEEKDAYS[new Date(`${ctx.today}T12:00:00Z`).getUTCDay()];
  return [
    from === "audio"
      ? `A team lead is DICTATING the tasks given in the meeting "${ctx.meetingTitle}", one after another. Turn every task they say into a task for the team's task tracker.`
      : `These are rough notes of the tasks given in the meeting "${ctx.meetingTitle}" (typed fast, often in Gujarati or Gujarati-English, with spelling mistakes). Turn every task in them into a task for the team's task tracker.`,
    ...(from === "audio" ? LANGUAGE : ["The notes may be Gujarati (in Gujarati or Latin letters), Hindi or English, mixed. Read them for meaning."]),
    "",
    "Rules:",
    "- One task per thing to be done. Split a sentence that gives two different jobs; join what is said twice about the same job into one task. Leave out chit-chat, thinking aloud, corrections (\"no, not that…\") — use what they settled on.",
    "- A decision with nothing to do is not a task, unless it is said as one.",
    "- Keep who does what exactly as said: an instruction for everyone meanwhile (\"abhi default values thi chalavanu\") stays separate from the job one person does in parallel.",
    ...WORDING.map((r) => `- ${r}`),
    `- heard: what was said for this task, in the ${from === "audio" ? "speaker's" : "notes'"} own words and language (Gujarati in Latin letters is fine), shortened to at most 200 characters.`,
    `- owners: EVERY person the task is clearly given to (named or addressed: "Yashbhai, tame…", "Kishan karshe", "Riya ane Jay joi lejo"), each written exactly as in the people list below. Names listed after the task — "Fix the login crash - Sanket, Kashish, Neel Pandya", "… → Riya, Jay", "(Kishan)" — mean ALL of them. "bhai", "ben", "sir" are not part of a name. Someone unclear or not in the list is left out; nobody given: an empty list. Never guess.`,
    "- app: ONLY when the task is clearly about one app named for it and that app is in the app list below; write it exactly as in the list. Otherwise null.",
    `- ${TYPE_RULE}`,
    "- kind: \"app\" ONLY when app is set AND the work changes that app itself so it ships in the app's next release (a feature, fix or change in the app, or its build). \"general\" for everything else — research, comparing, testing, design, documents, data, server or panel work, follow-ups, decisions to take — even when it is about one app.",
    `- due: ONLY when a deadline was said, as a date YYYY-MM-DD. Today is ${wd}, ${ctx.today} (India). "kale" = tomorrow, "parmdivas" = the day after, "Friday sudhi" = the coming Friday (next week's if today is Friday), "aavta week" = next Monday, "aavti meeting" / "next meeting" = null. Otherwise null.`,
    "- zoho_ids: Zoho task IDs given for THIS task, exactly as written (\"Zoho FH-T245\", \"zoho id 4521\", a Zoho link). Our own task numbers (T-123) are never Zoho IDs. None given: an empty list. Never invent one.",
    `- At most ${MAX_DRAFTS} tasks. Nothing to do was said: an empty list.`,
    "",
    ctx.people.length ? `People (the ONLY possible owners): ${ctx.people.join(", ")}.` : "No people list: owners is always empty.",
    ctx.apps.length ? `Apps (the ONLY possible apps): ${ctx.apps.join(", ")}.` : "No app list: app is always null.",
  ].join("\n");
}

const oneLine = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");
const para = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max) : "");

/** The AI's Zoho IDs for one draft, kept only when they are real IDs; else any written in what was heard. */
function draftZoho(t: Record<string, unknown>): string[] {
  const given = (Array.isArray(t.zoho_ids) ? t.zoho_ids : []).filter((x): x is string => typeof x === "string").map(zohoIdOf).filter((x): x is string => !!x);
  const ids = given.length ? given : zohoIdsIn(typeof t.heard === "string" ? t.heard : "");
  return [...new Set(ids)].slice(0, ZOHO_MAX);
}

/** The model's answer, checked: names and apps only from the lists, real dates, bounded sizes. */
export function cleanDrafts(raw: unknown, ctx: DraftContext): TaskDraft[] {
  const list = raw && typeof raw === "object" && Array.isArray((raw as { tasks?: unknown }).tasks) ? ((raw as { tasks: unknown[] }).tasks) : [];
  const pick = (v: unknown, from: string[]) => {
    const s = oneLine(v, 120).toLowerCase();
    return (s && from.find((x) => x.toLowerCase() === s)) || null;
  };
  const out: TaskDraft[] = [];
  for (const r of list.slice(0, MAX_DRAFTS)) {
    if (!r || typeof r !== "object") continue;
    const t = r as Record<string, unknown>;
    const title = oneLine(t.title, LIMITS.title).replace(/[.。]+$/, "");
    if (!title) continue;
    const app = pick(t.app, ctx.apps);
    const due = typeof t.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t.due) && !Number.isNaN(Date.parse(t.due)) && t.due >= ctx.today ? t.due : null;
    const zoho_ids = draftZoho(t);
    out.push({
      ...(zoho_ids.length ? { zoho_ids } : {}),
      title: title.charAt(0).toUpperCase() + title.slice(1),
      description: para(t.description, 2000),
      heard: oneLine(t.heard, 240),
      // Several people, or one; a single "owner" string (older answers, recording action items) may hold "A, B".
      owners: matchPeople(Array.isArray(t.owners) ? t.owners : t.owner, ctx.people),
      app,
      due,
      type: isType(t.type) ? t.type : "feature",
      kind: app && t.kind === "app" ? "app" : "general",
    });
  }
  return out;
}

/**
 * A browser recording as audio the AI reads: Chrome/Edge/Firefox record WebM, which is rewrapped
 * as Ogg Opus (no re-encoding); Safari's MP4/AAC goes as it is.
 */
export async function audioPart(bytes: Uint8Array, mime: string): Promise<GeminiPart | null> {
  if (!bytes.length) return null;
  const base = mime.split(";")[0].trim().toLowerCase();
  if (base.endsWith("/webm")) {
    const parsed = parseHead(bytes);
    if (!parsed || !("info" in parsed)) return null;
    const { info } = parsed;
    const body = new Blob([bytes.slice(info.firstCluster)]).stream();
    const { packets } = await extractOpus(body, info, 0, Number.POSITIVE_INFINITY);
    if (!packets.length) return null;
    const head = isOpusHead(info.codecPrivate) ? info.codecPrivate : makeOpusHead(info.channels);
    return { inline_data: { mime_type: "audio/ogg", data: Buffer.from(muxOggOpus(head, packets)).toString("base64") } };
  }
  const ok = ["audio/mp4", "audio/aac", "audio/ogg", "audio/mpeg", "audio/wav", "audio/x-m4a"];
  if (!ok.includes(base)) return null;
  return { inline_data: { mime_type: base === "audio/x-m4a" ? "audio/mp4" : base, data: Buffer.from(bytes).toString("base64") } };
}

export async function draftTasks(input: { audio: GeminiPart } | { notes: string }, ctx: DraftContext): Promise<TaskDraft[]> {
  const from = "audio" in input ? "audio" : "notes";
  const parts: GeminiPart[] = "audio" in input ? [input.audio, { text: "List the tasks dictated in this recording." }] : [{ text: `Notes:\n"""\n${input.notes}\n"""` }];
  const raw = await generateJson<unknown>(parts, {
    system: system(ctx, from),
    schema: SCHEMA,
    temperature: 0.2,
    maxOutputTokens: 8192,
    attemptMs: 60_000,
    deadline: Date.now() + 100_000,
  });
  const drafts = cleanDrafts(raw, ctx);
  return "notes" in input ? withTrailingOwners(drafts, input.notes, ctx.people) : drafts;
}

/**
 * Notes often name the people at the end of a task's line ("… - Sanket, Kashish, Neel Pandya"). The AI
 * is told so, but this makes sure: each such line's people are added to the draft made from that line.
 */
export function withTrailingOwners(drafts: TaskDraft[], notes: string, people: string[]): TaskDraft[] {
  if (!drafts.length || !people.length) return drafts;
  for (const line of notes.split("\n")) {
    const names = trailingOwners(line, people);
    if (!names.length) continue;
    const text = line.replace(/\s[-–—:]\s*[^-–—:]+$/, "").trim();
    const d = drafts.length === 1 ? drafts[0] : likelyTask({ text }, drafts);
    if (d) d.owners = [...new Set([...d.owners, ...names])];
  }
  return drafts;
}

/* ---------------- Fix wording (one typed task) ---------------- */

const POLISH_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, description: { type: "string" }, type: { type: "string", enum: [...TASK_TYPES] } },
  required: ["title", "description", "type"],
};

/**
 * A short answer someone is waiting for: each model gets a few seconds (they answer in ~1 s), and
 * if the first hasn't answered after `hedgeMs` a second model is asked at the same time — the
 * first good answer wins, so one busy or stuck model never holds the person up.
 */
async function quickJson<T>(parts: GeminiPart[], opts: GenerateOptions, hedgeMs = 3500): Promise<T> {
  let settled = false;
  const first = generateJson<T>(parts, opts).finally(() => {
    settled = true;
  });
  const second = new Promise<T>((resolve, reject) =>
    setTimeout(() => {
      if (settled) return reject(new Error("not needed"));
      generateJson<T>(parts, { ...opts, avoidModels: [modelOrder()[0]], startKey: 1 }).then(resolve, reject);
    }, hedgeMs),
  );
  try {
    return await Promise.any([first, second]);
  } catch (e) {
    const errs = e instanceof AggregateError ? e.errors : [e];
    throw errs.find((x) => x instanceof GeminiError) ?? errs[0];
  }
}


export async function polishTask(title: string, description: string): Promise<{ title: string; description: string; type: TaskType | null }> {
  const split = !description.trim();
  const raw = await quickJson<{ title?: unknown; description?: unknown; type?: unknown }>(
    [{ text: split ? `Task as typed:\n${title}` : `Title:\n${title}\n\nDescription:\n${description}` }],
    {
      system: [
        "Write one task of a software team's task tracker in clear, correct, simple English. The text may be Gujarati or Hindi (in their own script or Latin letters), English, or a mix, with spelling mistakes.",
        "",
        "Rules:",
        ...WORDING.map((r) => `- ${r}`),
        `- ${TYPE_RULE}`,
        ...(split
          ? [
              "- The person typed the WHOLE task in one go. Make a short title (what has to be done) and put every other detail they gave into the description — which screen, the condition, the expected behaviour, who provides what, examples, numbers. Nothing they wrote may be lost, and nothing may be added.",
              "- If what they typed is only a short title with no further detail, fix it and leave the description empty.",
            ]
          : [
              "- Keep everything already written. Fix what is wrong, and make a vague title specific (what and where) using the facts in the description; tidy the description into clear sentences without adding anything new.",
              "- Keep line breaks and lists of the description where they help.",
            ]),
      ].join("\n"),
      schema: POLISH_SCHEMA,
      temperature: 0.2,
      maxOutputTokens: 2048,
      attemptMs: 9_000,
      deadline: Date.now() + 40_000,
    },
  );
  const t = oneLine(raw?.title, LIMITS.title).replace(/[.。]+$/, "");
  return {
    title: t ? t.charAt(0).toUpperCase() + t.slice(1) : title.slice(0, LIMITS.title),
    description: para(raw?.description, LIMITS.description) || description.trim(),
    type: isType(raw?.type) ? raw.type : null,
  };
}

/* ---------------- action items heard in a recording → drafts ---------------- */

/** A draft made from a recording's action item; `ref` names the item (recording + place + wording). */
export interface ActionDraft extends TaskDraft {
  ref: string;
}

/** How titles are compared ("Add offline punching." = "add offline  punching"). */
export const titleKey = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (base: string, n: number) => ymd(new Date(Date.parse(`${base}T00:00:00Z`) + n * 86_400_000));
const validDay = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? ymd(dt) : null;
};
const monthOf = (s: string) => {
  const i = MONTHS.indexOf(s.slice(0, 3));
  return i >= 0 && (s.length === 3 || s.startsWith(MONTHS[i]) || s === "sept") ? i : -1;
};

/**
 * A deadline as it was SAID in the meeting ("Friday", "by 18 Dec", "tomorrow", "next week", "end of
 * month") → a date, counted from the meeting's day `base` (YYYY-MM-DD). Anything vaguer ("next
 * meeting", "soon") → null: the person sets it in the list.
 */
export function spokenDue(raw: string | null | undefined, base: string): string | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(base)) return null;
  let s = raw.toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/^(by|till|until|before|on|this|coming|the)\s+/, "").replace(/^(the|this|coming)\s+/, "").trim();
  if (!s) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) return validDay(+iso[1], +iso[2] - 1, +iso[3]);
  const baseDay = new Date(`${base}T00:00:00Z`).getUTCDay();
  if (/^(today|eod|end of (the )?day|aaje|aaj)$/.test(s)) return base;
  if (/^(tomorrow|kale|kal)$/.test(s)) return addDays(base, 1);
  if (/^(day after tomorrow|parmdivas|parso)$/.test(s)) return addDays(base, 2);
  if (/^(end of (the )?week|week ?end|this week)$/.test(s)) return addDays(base, (5 - baseDay + 7) % 7);
  if (/^(next week|aavta week|aavte week)$/.test(s)) return addDays(base, ((1 - baseDay + 7) % 7) || 7);
  if (/^(end of (the )?month|month ?end)$/.test(s)) {
    const d = new Date(`${base}T00:00:00Z`);
    return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
  }
  const inN = /^(?:in )?(\d{1,2}) (day|days|week|weeks)$/.exec(s);
  if (inN) return addDays(base, +inN[1] * (inN[2].startsWith("week") ? 7 : 1));
  const wd = /^(next )?([a-z]+?)(day)?( sudhi)?$/.exec(s);
  if (wd) {
    const i = DAY_NAMES.indexOf(wd[2].slice(0, 3));
    const name = `${wd[2]}${wd[3] ?? ""}`;
    if (i >= 0 && /^(sun|mon|tue|tues|wed|wednes|thu|thur|thurs|fri|sat|satur)(day)?$/.test(name)) return addDays(base, ((i - baseDay + 7) % 7) || 7);
  }
  // "18 Dec", "18th December 2026", "Dec 18", "18/12", "18/12/2026"
  const year = +base.slice(0, 4);
  const withYear = (m: number, d: number, y?: number) => {
    if (y !== undefined) return validDay(y < 100 ? 2000 + y : y, m, d);
    const day = validDay(year, m, d);
    return day && day < base ? validDay(year + 1, m, d) : day;
  };
  const dm = /^(\d{1,2})(?:st|nd|rd|th)? (?:of )?([a-z]+)(?: (\d{2,4}))?$/.exec(s);
  if (dm && monthOf(dm[2]) >= 0) return withYear(monthOf(dm[2]), +dm[1], dm[3] ? +dm[3] : undefined);
  const md = /^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{2,4}))?$/.exec(s);
  if (md && monthOf(md[1]) >= 0) return withYear(monthOf(md[1]), +md[2], md[3] ? +md[3] : undefined);
  const num = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/.exec(s); // Indian order: day / month
  if (num) return withYear(+num[2] - 1, +num[1], num[3] ? +num[3] : undefined);
  return null;
}

/** A type for an item saved before the AI gave one: a guess from its words (the person can change it). */
export function guessType(text: string): TaskType {
  const s = ` ${text.toLowerCase()} `;
  if (/\b(fix|bug|crash|crashes|issue|error|broken|not working|wrong)\b/.test(s)) return "bug";
  if (/\b(test|testing|qa|verify|re-?check)\b/.test(s)) return "qa";
  if (/\b(design|mockup|mock-up|figma|ui\/ux|wireframe)\b/.test(s)) return "design";
  if (/\b(marketing|promo|promotion|post|posts|campaign|store listing|screenshots|video)\b/.test(s)) return "marketing";
  if (/\b(release|publish|upload|build|go live)\b/.test(s)) return "release";
  if (/\b(research|compare|explore|find out|decide|finalise|finalize|study|analy[sz]e|discuss)\b/.test(s)) return "research";
  if (/\b(improve|optimi[sz]e|speed up|faster|change|update|rename|move)\b/.test(s)) return "improvement";
  if (/\b(add|new|create|implement|show|support|allow|enable)\b/.test(s)) return "feature";
  return "other";
}

function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * A meeting's recording action items (tasks only) → drafts for the review list, checked exactly
 * like voice drafts (owners and apps only from the lists, real future dates). `meetingDay` is the
 * meeting's IST day (spoken deadlines count from it); items whose title already is a task of the
 * meeting (`existing` titles) are left out, as are repeats. No AI call.
 */
export function actionItemDrafts(
  items: { recording_id: string; index: number; kind?: string; text: string; title?: string; description?: string; type?: string; scope?: string; app?: string | null; owner?: string | null; due?: string | null }[],
  ctx: DraftContext,
  meetingDay: string,
  existing: string[],
  max = 100,
): ActionDraft[] {
  const taken = new Set(existing.map(titleKey).filter(Boolean));
  const out: ActionDraft[] = [];
  for (const it of items) {
    if (out.length >= max) break;
    if (it.kind === "decision" || typeof it.text !== "string" || !it.text.trim()) continue;
    const text = it.text.replace(/\s+/g, " ").trim();
    const title = (typeof it.title === "string" && it.title.trim()) || text;
    if (taken.has(titleKey(title)) || taken.has(titleKey(text))) continue;
    const dueSaid = typeof it.due === "string" ? it.due.trim() : "";
    const type = isType(it.type) ? it.type : guessType(`${title} ${text}`);
    const [d] = cleanDrafts(
      {
        tasks: [
          {
            title,
            description: typeof it.description === "string" ? it.description : "",
            // What the recording heard (the plain point), with the deadline as it was said.
            heard: [titleKey(text) !== titleKey(title) ? text : "", dueSaid ? `due: ${dueSaid}` : ""].filter(Boolean).join(" · "),
            owners: it.owner ? [it.owner] : [],
            app: it.app ?? null,
            due: spokenDue(dueSaid, meetingDay),
            type,
            kind: it.scope === "app" ? "app" : "general",
          },
        ],
      },
      ctx,
    );
    if (!d) continue;
    taken.add(titleKey(d.title));
    out.push({ ...d, ref: `${it.recording_id}:${it.index}:${shortHash(text)}` });
  }
  return out;
}
