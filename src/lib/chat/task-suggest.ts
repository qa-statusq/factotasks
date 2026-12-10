/**
 * "Create task?" under a chat message that reads like work given to someone ("Riya please fix the
 * login crash by Friday", "@Kunal can you update the store screenshots tomorrow"). Pure: the browser
 * decides cheaply whether to offer it (no AI per message); the server and the browser both use the
 * plain fallback (title from the text, the person mentioned, the due date from the words) when the AI
 * isn't there.
 */

import { LIMITS, type TaskType } from "@/lib/domain";

export interface TaskSuggestion {
  title: string;
  description: string;
  assignee_ids: string[];
  app_id: string | null;
  /** YYYY-MM-DD (India). */
  due_date: string | null;
  type: TaskType | null;
  /** The AI worded it (false = the plain fallback). */
  ai: boolean;
}

/** A person the message may be addressed to. */
export interface SuggestPerson {
  id: string;
  first_name: string | null;
}

const ACTION =
  /\b(fix|fixe?d|update|add|check|make|create|change|remove|delete|send|share|upload|test|review|prepare|finish|complete|build|deploy|release|publish|implement|design|write|look\s+into|look\s+at|handle|resolve|follow\s+up|set\s+up|setup|verify|confirm|merge|push|submit|replace|move|rename|improve|optimi[sz]e|debug|investigate|draft|call|arrange|plan|schedule|edit|correct|karje|karjo|kari\s+de(?:jo|je)?|jo[iy]\s+lejo|mokal(?:je|jo|vanu))\b/i;
const REQUEST = /\b(please|pls|plz|kindly|can\s+you|could\s+you|would\s+you|will\s+you|need\s+(?:you\s+)?to|make\s+sure|don'?t\s+forget|remember\s+to)\b/i;
const WEEKDAY_WORDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_RE = /\b(?:(this|next|coming)\s+)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|sday|urday)?\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DUE =
  /\b(today|tonight|aaje|aje|tomorrow|tmrw|tmr|kale|day\s+after\s+tomorrow|eod|eow|end\s+of\s+(?:the\s+)?(?:day|week)|this\s+week|next\s+week|asap|by\s+(?:\d{1,2}(?:st|nd|rd|th)?|mon|tue|wed|thu|fri|sat|sun|next|this|tomorrow|today|eod|end))\b/i;
// 20/12, 20-12-2026. Only "/" or "-" (a dot is a version: "3.4.1 build"), and never a piece of a longer
// number ("1.20/12", "20/12/5/6").
const DATE_NUM = /(?<!\d|\d[./-])(\d{1,2})([/-])(\d{1,2})(?:\2(\d{2,4}))?(?!\.?\d|[/-]\d)/;
const DATE_DAY_MON = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;
const DATE_MON_DAY = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The people a message names (by @mention or by first name as a word), except the sender. */
export function addressedTo(body: string, mentions: string[], people: SuggestPerson[], senderId: string | null): string[] {
  const out = new Set(mentions.filter((id) => id !== senderId));
  for (const p of people) {
    const n = p.first_name?.trim();
    if (!n || n.length < 3 || p.id === senderId || out.has(p.id)) continue;
    if (new RegExp(`(^|[^\\p{L}])@?${escapeRe(n)}(?![\\p{L}])`, "iu").test(body)) out.add(p.id);
  }
  return [...out];
}

/** Does this message read like a job given to someone? Cheap: words only, no AI. */
export function looksLikeTask(
  m: { body: string; mentions: string[]; sender_id: string | null; kind: string; deleted_at: string | null; task_numbers?: number[] },
  people: SuggestPerson[],
  meId: string | null,
): boolean {
  if (m.kind !== "text" || m.deleted_at) return false;
  const body = m.body.trim();
  if (body.length < 10 || body.length > 600) return false;
  // Already about a task (T-12 written in it).
  if (m.task_numbers?.length) return false;
  const named = addressedTo(body, m.mentions, people, m.sender_id).filter((id) => id !== m.sender_id);
  // My own message: only when I give it to someone else.
  if (m.sender_id === meId && !m.mentions.some((id) => id !== meId)) return false;
  const action = ACTION.test(body);
  const request = REQUEST.test(body);
  const due = hasDue(body);
  if (named.length) return action || (request && due) || (due && body.split(/\s+/).length >= 4);
  // Not addressed: only a clear request with a verb and a deadline ("please fix the crash by Friday").
  return m.sender_id !== meId && request && action && due;
}

export function hasDue(text: string): boolean {
  return DUE.test(text) || WEEKDAY_RE.test(text) || DATE_DAY_MON.test(text) || DATE_MON_DAY.test(text) || validNumDate(text);
}

function validNumDate(text: string): boolean {
  const m = DATE_NUM.exec(text);
  if (!m) return false;
  const d = Number(m[1]);
  const mo = Number(m[3]);
  return d >= 1 && d <= 31 && mo >= 1 && mo <= 12;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (today: string, n: number) => ymd(new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000));
const weekday = (today: string) => new Date(`${today}T00:00:00Z`).getUTCDay();

function dated(today: string, day: number, month: number, year?: number): string | null {
  const y0 = Number(today.slice(0, 4));
  let y = year ? (year < 100 ? 2000 + year : year) : y0;
  const make = (yy: number) => {
    const t = Date.UTC(yy, month - 1, day);
    const s = ymd(new Date(t));
    return Number(s.slice(8, 10)) === day ? s : null;
  };
  let s = make(y);
  // "12 Jan" written in December means next year's.
  if (s && !year && s < today) s = make(++y);
  return s;
}

/** The deadline the words give, as YYYY-MM-DD (India), else null. `today` is YYYY-MM-DD in India. */
export function parseDue(text: string, today: string): string | null {
  const t = text.toLowerCase();
  if (/\bday\s+after\s+tomorrow\b|\bparm?divase?\b/.test(t)) return addDays(today, 2);
  if (/\b(tomorrow|tmrw|tmr|kale)\b/.test(t)) return addDays(today, 1);
  if (/\b(today|tonight|aaje|aje|eod|end\s+of\s+(?:the\s+)?day|asap)\b/.test(t)) return today;
  let m = DATE_DAY_MON.exec(t);
  if (m) return dated(today, Number(m[1]), MONTHS.indexOf(m[2].slice(0, 3)) + 1);
  m = DATE_MON_DAY.exec(t);
  if (m) return dated(today, Number(m[2]), MONTHS.indexOf(m[1].slice(0, 3)) + 1);
  m = DATE_NUM.exec(t);
  // Indian order: day/month(/year).
  if (m && Number(m[3]) >= 1 && Number(m[3]) <= 12) return dated(today, Number(m[1]), Number(m[3]), m[4] ? Number(m[4]) : undefined);
  const wd = weekday(today);
  if (/\b(eow|end\s+of\s+(?:the\s+)?week|this\s+week)\b/.test(t)) return addDays(today, wd <= 5 ? 5 - wd : 0);
  m = WEEKDAY_RE.exec(t);
  if (m) {
    const target = WEEKDAY_WORDS.indexOf(m[2].slice(0, 3));
    let n = (target - wd + 7) % 7;
    // The coming one ("Friday", "next Friday" alike); said on that very day: next week's.
    if (n === 0) n = 7;
    return addDays(today, n);
  }
  if (/\bnext\s+week\b/.test(t)) return addDays(today, ((1 - wd + 7) % 7) || 7);
  return null;
}

/** The message as a task title: names, "please / can you", the deadline words and the chatter taken off. */
export function cleanTitle(body: string, people: SuggestPerson[]): string {
  let s = body.replace(/\s+/g, " ").trim();
  // A leading name (or several): "@Riya", "Riya,", "Riya and Kunal".
  const names = people.map((p) => p.first_name?.trim()).filter((n): n is string => !!n && n.length >= 2).map(escapeRe);
  if (names.length) {
    const lead = new RegExp(`^(?:(?:hi|hey|hello)\\s+)?(?:@?(?:${names.join("|")})(?:\\s*(?:bhai|ben|sir))?\\s*(?:,|:|-|and|&)?\\s*)+`, "iu");
    s = s.replace(lead, "");
  }
  s = s.replace(/@[\p{L}]+\s*/gu, "");
  s = s.replace(/^(?:(?:please|pls|plz|kindly|can\s+you|could\s+you|would\s+you|will\s+you|you\s+need\s+to|need\s+you\s+to|make\s+sure\s+(?:to|you)?|don'?t\s+forget\s+to|remember\s+to)\s*,?\s*)+/i, "");
  s = s.replace(/\s*\b(?:please|pls|plz)\b\s*/gi, " ");
  // Deadline words at the end: "by Friday", "tomorrow", "EOD", "by 12 Dec".
  s = s.replace(/[\s,]*(?:\b(?:by|before|till|until|on)\s+)?(?:(?:this|next|coming)\s+)?(?:today|tonight|tomorrow|tmrw|tmr|eod|eow|end\s+of\s+(?:the\s+)?(?:day|week)|this\s+week|next\s+week|asap|(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|rsday|sday|urday)?|\d{1,2}(?:st|nd|rd|th)?\s+[a-z]{3,9}|[a-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?|(?<![\d.])\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s*[.?!]*$/i, "");
  s = s.replace(/[\s,;:?!.]+$/, "").replace(/\s{2,}/g, " ").trim();
  if (!s) s = body.replace(/\s+/g, " ").trim();
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return s.length > LIMITS.title ? `${s.slice(0, LIMITS.title - 1).trimEnd()}…` : s;
}

/** Without the AI: the cleaned text, the person named, the deadline from the words. */
export function fallbackSuggestion(
  m: { body: string; mentions: string[]; sender_id: string | null },
  people: SuggestPerson[],
  today: string,
  appId: string | null,
): TaskSuggestion {
  const body = m.body.trim();
  const title = cleanTitle(body, people);
  return {
    title,
    // The whole message when the title had to drop part of it.
    description: title.length + 25 < body.length ? body : "",
    assignee_ids: addressedTo(body, m.mentions, people, m.sender_id).slice(0, 5),
    app_id: appId,
    due_date: parseDue(body, today),
    type: null,
    ai: false,
  };
}
