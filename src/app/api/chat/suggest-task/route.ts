import { NextRequest, NextResponse } from "next/server";
import { requireAccessUser } from "@/lib/guard";
import { fail, readJsonObject, serverError, withErrors } from "@/lib/api";
import { getSupabase } from "@/lib/supabase";
import { visibleAppIds } from "@/lib/visibility";
import { isUuid } from "@/lib/validate";
import { rateLimitedLocal } from "@/lib/rate-limit";
import { isYmd, istToday } from "@/lib/ist";
import { displayName } from "@/lib/name";
import { LIMITS, TASK_TYPES, type TaskType } from "@/lib/domain";
import { GeminiError, generateJson, geminiConfigured } from "@/lib/gemini";
import { chatForUser, chatGate } from "@/lib/chat/server";
import { fallbackSuggestion, type SuggestPerson, type TaskSuggestion } from "@/lib/chat/task-suggest";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: "string" },
    assignees: { type: "array", items: { type: "string" } },
    app: { type: "string", nullable: true },
    due: { type: "string", nullable: true },
    type: { type: "string", enum: [...TASK_TYPES] },
  },
  required: ["title", "description", "assignees", "app", "due", "type"],
};

/**
 * "Create task?" under a chat message: the message (and the few before it, for context) turned into a
 * task to check in the task form — nothing is created here. People only from the chat's members, the app
 * from the app group or the app list, the due date as an India date. Without the AI (or if it fails):
 * the plain fallback (cleaned text, the person named, the deadline from the words).
 *   body: { chat_id, message_id }  →  TaskSuggestion
 */
async function handlePOST(req: NextRequest) {
  const u = await requireAccessUser();
  if (u instanceof NextResponse) return u;
  const chatClosed = await chatGate(u);
  if (chatClosed) return chatClosed;
  const b = await readJsonObject(req);
  if (!isUuid(b.chat_id) || !isUuid(b.message_id)) return fail("Message not found", 404);
  const chatId = b.chat_id as string;
  const access = await chatForUser(u.uid, chatId);
  if (!access) return fail("Message not found", 404);
  const limited = rateLimitedLocal(u.uid, "chat-suggest-task", 20, 600);
  if (limited) return limited;

  const sb = getSupabase();
  // Only apps this person may see are named to the AI (and offered back).
  const mayApps = await visibleAppIds(u);
  const [msgRes, membersRes, chatRes, appsRes] = await Promise.all([
    sb.from("chat_messages").select("id, seq, sender_id, kind, body, mentions, deleted_at").eq("id", b.message_id).eq("chat_id", chatId).maybeSingle(),
    sb.from("chat_members").select("user_id, user:users(first_name, last_name, email, is_active)").eq("chat_id", chatId),
    sb.from("chats").select("app_id").eq("id", chatId).maybeSingle(),
    sb.from("apps").select("id, name").neq("status", "archived").order("name"),
  ]);
  if (msgRes.error || membersRes.error || chatRes.error || appsRes.error) return serverError(msgRes.error ?? membersRes.error ?? chatRes.error ?? appsRes.error);
  const m = msgRes.data as { id: string; seq: number; sender_id: string | null; kind: string; body: string; mentions: string[] | null; deleted_at: string | null } | null;
  if (!m || m.kind !== "text" || m.deleted_at || !m.body.trim()) return fail("Message not found", 404);

  type U = { first_name: string | null; last_name: string | null; email: string; is_active: boolean };
  const members = ((membersRes.data ?? []) as unknown as { user_id: string; user: U | U[] | null }[])
    .map((r) => ({ id: r.user_id, u: Array.isArray(r.user) ? r.user[0] : r.user }))
    .filter((r): r is { id: string; u: U } => !!r.u && r.u.is_active !== false)
    .map((r) => ({ id: r.id, first_name: r.u.first_name, name: displayName(r.u.first_name, r.u.last_name) || r.u.email.split("@")[0] }));
  const people: SuggestPerson[] = members.map((p) => ({ id: p.id, first_name: p.first_name }));
  const apps = ((appsRes.data ?? []) as { id: string; name: string }[]).filter((a) => mayApps === null || mayApps.includes(a.id));
  const chatApp = (chatRes.data?.app_id as string | null) ?? null;
  const today = istToday();
  const msg = { body: m.body, mentions: m.mentions ?? [], sender_id: m.sender_id };
  const fallback = fallbackSuggestion(msg, people, today, chatApp);
  if (!geminiConfigured()) return NextResponse.json(fallback);

  // A few messages before it, for "this", "that build", "the same for iOS".
  const { data: before } = await sb
    .from("chat_messages")
    .select("sender_id, body")
    .eq("chat_id", chatId)
    .eq("kind", "text")
    .is("deleted_at", null)
    .is("parent_id", null)
    .lt("seq", m.seq)
    .gte("seq", m.seq - 8)
    .order("seq", { ascending: false })
    .limit(4);
  const nameOf = (id: string | null) => members.find((p) => p.id === id)?.name ?? "Someone";
  const context = ((before ?? []) as { sender_id: string | null; body: string }[])
    .reverse()
    .map((x) => `${nameOf(x.sender_id)}: ${x.body.replace(/\s+/g, " ").slice(0, 300)}`);
  const appName = chatApp ? apps.find((a) => a.id === chatApp)?.name ?? null : null;
  const wd = WEEKDAYS[new Date(`${today}T12:00:00Z`).getUTCDay()];

  try {
    const raw = await generateJson<{ title?: unknown; description?: unknown; assignees?: unknown; app?: unknown; due?: unknown; type?: unknown }>(
      [
        {
          text: [
            context.length ? `Earlier in the chat (context only):\n${context.join("\n")}\n` : "",
            `The message (from ${nameOf(m.sender_id)}):\n${m.body.slice(0, 2000)}`,
          ].join("\n"),
        },
      ],
      {
        system: [
          "A chat message of a mobile app team gives someone a job. Turn it into ONE task for the team's task tracker. The text may be English, Gujarati or Hindi (also in Latin letters), mixed.",
          "",
          "Rules:",
          "- Keep the MEANING exactly. Never add a detail, step, person, app or date that the message doesn't give. Keep the team's own terms, names, numbers and versions.",
          "- title: one short line in simple English, at most about 12 words, starting with a verb (Fix, Add, Update, Check, Share…), no full stop, no person's name, no deadline words.",
          "- description: only useful details from the message the title doesn't carry, one to three short sentences. Empty when the title says it all. No greetings.",
          "- assignees: the people the job is given to (addressed by name or @name), written exactly as in the people list. Not the sender unless they give it to themselves. Unclear: an empty list. Never guess.",
          "- app: ONLY when the message is clearly about one app in the app list; exactly as written there. Otherwise null.",
          `- due: ONLY when a deadline is given, as YYYY-MM-DD. Today is ${wd}, ${today} (India). "EOD"/"today" = today, "tomorrow"/"kale" = tomorrow, a weekday = the coming one (next week's if it is today), "this week" = this Friday, "next week" = next Monday. Otherwise null.`,
          `- type: exactly one of ${TASK_TYPES.join(", ")} — feature = new function; bug = something broken to fix; improvement = change something that works; design = UI/UX; qa = testing/checking; release = build, publish, store upload; research = explore/compare/decide; marketing = store listing, posts, content; other = none of these.`,
          "- No emojis, no markdown.",
          "",
          `People (the ONLY possible assignees): ${members.map((p) => p.name).join(", ") || "none"}.`,
          appName ? `This chat is the group of the app ${appName}: use it unless the message clearly names another app.` : "",
          apps.length ? `Apps (the ONLY possible apps): ${apps.map((a) => a.name).join(", ")}.` : "No apps: app is always null.",
        ].filter(Boolean).join("\n"),
        schema: SCHEMA,
        temperature: 0.2,
        maxOutputTokens: 1024,
        attemptMs: 8_000,
        deadline: Date.now() + 20_000,
      },
    );
    return NextResponse.json(clean(raw, { fallback, members, apps, chatApp, today }));
  } catch (e) {
    if (e instanceof GeminiError) {
      console.error("[suggest-task] AI service:", e.status, e.message);
      return NextResponse.json(fallback);
    }
    throw e;
  }
}

const oneLine = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** The AI's answer, checked: people and apps only from the lists, a real date not in the past, bounded text. */
function clean(
  raw: { title?: unknown; description?: unknown; assignees?: unknown; app?: unknown; due?: unknown; type?: unknown },
  ctx: { fallback: TaskSuggestion; members: { id: string; name: string }[]; apps: { id: string; name: string }[]; chatApp: string | null; today: string },
): TaskSuggestion {
  const title = oneLine(raw.title, LIMITS.title).replace(/[.。]+$/, "") || ctx.fallback.title;
  const description = typeof raw.description === "string" ? raw.description.replace(/[ \t]+/g, " ").trim().slice(0, Math.min(LIMITS.description, 2000)) : "";
  const byName = (v: unknown) => {
    const s = oneLine(v, 120).toLowerCase();
    return s ? ctx.members.find((p) => p.name.toLowerCase() === s)?.id ?? null : null;
  };
  const picked = Array.isArray(raw.assignees) ? [...new Set(raw.assignees.map(byName).filter((x): x is string => !!x))].slice(0, 5) : [];
  const appName = oneLine(raw.app, 120).toLowerCase();
  const app = (appName && ctx.apps.find((a) => a.name.toLowerCase() === appName)?.id) || ctx.chatApp;
  // The AI answered: its "no deadline" stands (the word rules misread things like "3.4.1 build" as dates);
  // the rules' date is used only when the AI call failed (the catch above returns the whole fallback).
  const due = typeof raw.due === "string" && isYmd(raw.due) && raw.due >= ctx.today ? raw.due : null;
  const type = typeof raw.type === "string" && (TASK_TYPES as readonly string[]).includes(raw.type) ? (raw.type as TaskType) : null;
  return {
    title,
    description,
    // The AI found nobody: the person named in the message (by @mention or name) still counts.
    assignee_ids: picked.length ? picked : ctx.fallback.assignee_ids,
    app_id: app ?? null,
    due_date: due,
    type,
    ai: true,
  };
}

export const POST = withErrors(handlePOST);
