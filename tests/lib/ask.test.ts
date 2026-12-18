import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "@/lib/auth";
import { fakeSupabase, has, opArgs, type Call, type Handler } from "../helpers/fake-supabase";

const db = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, chatOff: false }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => db.sb!.client }));
vi.mock("@/lib/chat/server", () => ({ chatGate: async () => (db.chatOff ? new Response(null, { status: 403 }) : null) }));
vi.mock("@/lib/gemini", () => ({ generateJson: vi.fn(async () => ({})), modelOrder: () => ["m1", "m2"], GeminiError: class GeminiError extends Error {} }));

import { answerLine, cleanPlan, localPlan, clockLabel, looksLikeQuestion, matchNames, rangeLabel, rankByTopic, topicTerms, weekStart, wordMatches, type AskContext } from "@/lib/ask";
import { memberTaskFilter, runPlan } from "@/lib/ask-run";
import { NONE_ID } from "@/lib/visibility";

const TODAY = "2026-12-10"; // a Thursday
const ctx: AskContext = {
  today: TODAY,
  meId: "me",
  people: [
    { id: "me", name: "Sanket Shah" },
    { id: "k1", name: "Kavy Patel" },
    { id: "k2", name: "Kavya Mehta" },
    { id: "j1", name: "Jay Joshi" },
    { id: "j2", name: "Jay Dave" },
  ],
  apps: [
    { id: "a1", name: "SwapMyFace" },
    { id: "a2", name: "Photo Editor Pro" },
  ],
  series: [{ id: "s1", name: "Weekly sync" }],
};
const admin: SessionUser = { uid: "me", role: "admin", email: "a@x", tv: 0, mc: false };
const member: SessionUser = { uid: "me", role: "member", email: "m@x", tv: 0, mc: false };

const plan = (raw: Record<string, unknown>, c: AskContext = ctx) => cleanPlan({ target: "tasks", limit: 20, ...raw }, c);
function withDb(handler: Handler) {
  db.sb = fakeSupabase(handler);
  return db.sb;
}
beforeEach(() => {
  db.chatOff = false;
  withDb(() => undefined);
});

describe("looksLikeQuestion", () => {
  it("spots questions, not plain searches", () => {
    expect(looksLikeQuestion("What did Kavy finish this week?")).toBe(true);
    expect(looksLikeQuestion("which tasks are blocked")).toBe(true);
    expect(looksLikeQuestion("Overdue Android tasks")).toBe(true);
    expect(looksLikeQuestion("show my tasks")).toBe(true);
    expect(looksLikeQuestion("kavy")).toBe(false);
    expect(looksLikeQuestion("release notes")).toBe(false);
    expect(looksLikeQuestion("whatsapp")).toBe(false); // a word, not "what"
  });
});

describe("matchNames", () => {
  it("exact, then first name (all of them), then prefix, then contains", () => {
    expect(matchNames("kavy patel", ctx.people).map((p) => p.id)).toEqual(["k1"]);
    expect(matchNames("Kavy", ctx.people).map((p) => p.id)).toEqual(["k1"]); // first name beats Kavya's prefix
    expect(matchNames("Jay", ctx.people).map((p) => p.id)).toEqual(["j1", "j2"]);
    expect(matchNames("swap", ctx.apps).map((a) => a.id)).toEqual(["a1"]);
    expect(matchNames("editor", ctx.apps).map((a) => a.id)).toEqual(["a2"]);
    expect(matchNames("Ramesh", ctx.people)).toEqual([]);
    expect(matchNames("", ctx.people)).toEqual([]);
  });
});

describe("cleanPlan", () => {
  it("maps names to ids from the lists only and keeps the answer's names", () => {
    const p = plan({ people: ["Kavy", "me"], apps: ["SwapMyFace"], statuses: ["done", "bogus"], done_from: "2026-12-07", done_to: TODAY });
    expect(p.personIds).toEqual(["k1", "me"]);
    expect(p.personNames).toEqual(["Kavy Patel", "you"]);
    expect(p.appIds).toEqual(["a1"]);
    expect(p.statuses).toEqual(["done"]);
    expect(p.unknown).toEqual([]);
  });

  it("reports unknown people / apps instead of widening the search", () => {
    const p = plan({ people: ["Ramesh"], apps: ["Secret App"] });
    expect(p.unknown).toEqual(["Ramesh", "Secret App"]);
    expect(answerLine(p, 0, TODAY)).toMatch(/Couldn't find “Ramesh” and “Secret App”/);
  });

  it("an app the asker can't see is unknown (their list holds only their apps)", () => {
    const p = plan({ apps: ["Photo Editor Pro"] }, { ...ctx, apps: [{ id: "a1", name: "SwapMyFace" }] });
    expect(p.appIds).toEqual([]);
    expect(p.unknown).toEqual(["Photo Editor Pro"]);
  });

  it("survives junk and bounds everything", () => {
    const p = cleanPlan({ target: "DROP TABLE", people: "x", limit: 10_000, done_from: "next friday", due_from: "2026-12-20", due_to: "2026-12-01", type: "nonsense", platform: "web", text: "a,(b)" }, ctx);
    expect(p.target).toBe("tasks");
    expect(p.personIds).toEqual([]);
    expect(p.limit).toBe(50);
    expect(p.doneFrom).toBeNull();
    expect([p.dueFrom, p.dueTo]).toEqual(["2026-12-01", "2026-12-20"]); // swapped into order
    expect(p.type).toBeNull();
    expect(p.platform).toBeNull();
    expect(p.text).toBe("a b"); // no PostgREST filter syntax
    expect(cleanPlan(null, ctx).target).toBe("tasks");
  });

  it("meetings-only people never get a task search", () => {
    expect(cleanPlan({ target: "tasks" }, { ...ctx, meetingsOnly: true }).target).toBe("meetings");
  });
});

describe("answer line", () => {
  it("dates read naturally", () => {
    expect(weekStart(TODAY)).toBe("2026-12-07");
    expect(rangeLabel("2026-12-07", TODAY, TODAY)).toBe("this week");
    expect(rangeLabel("2026-11-30", "2026-12-06", TODAY)).toBe("last week");
    expect(rangeLabel("2026-12-11", "2026-12-11", TODAY)).toBe("tomorrow");
    expect(rangeLabel("2026-12-01", "2026-12-04", TODAY)).toBe("from 1 Dec to 4 Dec");
    expect(rangeLabel(null, null, TODAY)).toBe("");
  });

  it("says what was found", () => {
    expect(answerLine(plan({ people: ["Kavy"], statuses: ["done"], done_from: "2026-12-07", done_to: TODAY }), 4, TODAY)).toBe("Kavy finished 4 tasks this week.");
    expect(answerLine(plan({ overdue: true, platform: "android" }), 3, TODAY)).toBe("3 overdue Android tasks.");
    expect(answerLine(plan({ apps: ["SwapMyFace"], statuses: ["on_hold"] }), 0, TODAY)).toBe("No SwapMyFace tasks on hold.");
    expect(answerLine(plan({ people: ["me"], due_from: "2026-12-11", due_to: "2026-12-11", open_only: true }), 1, TODAY)).toBe("1 task still open for you due tomorrow.");
    expect(answerLine(plan({ target: "meetings", about: "decisions" }), 1, TODAY, { decisions: 2, meetingTitle: "Weekly sync – 5 Dec" })).toBe("2 decisions and actions noted in “Weekly sync – 5 Dec”.");
    expect(answerLine(plan({ target: "messages", people: ["Jay Joshi"], text: "build" }), 0, TODAY)).toBe("No messages from Jay mentioning “build”.");
  });
});

describe("runPlan — visibility", () => {
  const taskCall = (calls: Call[]) => calls.find((c) => c.table === "tasks")!;

  it("a member's task search carries the Tasks-list visibility rule", async () => {
    const sb = withDb((c) => {
      if (c.table === "app_members") return { data: [{ app_id: "a1" }] };
      if (c.table === "tasks") return { data: [{ task_card: { id: "t1" } }], count: 1 };
    });
    const out = await runPlan(member, plan({ apps: ["SwapMyFace"], statuses: ["on_hold"] }), TODAY);
    const q = taskCall(sb.calls);
    expect(has(q, "or", memberTaskFilter("me", ["a1"]))).toBe(true);
    expect(has(q, "in", "status", ["on_hold"])).toBe(true);
    expect(has(q, "overlaps", "app_ids", ["a1"])).toBe(true);
    expect(out.tasks).toHaveLength(1);
    expect(out.answer).toBe("1 SwapMyFace task on hold.");
  });

  it("a member asking about an app outside their apps matches nothing", async () => {
    const sb = withDb((c) => (c.table === "app_members" ? { data: [{ app_id: "a1" }] } : c.table === "tasks" ? { data: [], count: 0 } : undefined));
    const p = plan({});
    p.appIds = ["a2"]; // as if it slipped through
    await runPlan(member, p, TODAY);
    expect(has(taskCall(sb.calls), "in", "id", [NONE_ID])).toBe(true);
  });

  it("admins search everything; people / done period / overdue map onto the query", async () => {
    const sb = withDb((c) => (c.table === "tasks" ? { data: [], count: 0 } : undefined));
    await runPlan(admin, plan({ people: ["Kavy"], done_from: "2026-12-07", done_to: TODAY }), TODAY);
    const q = taskCall(sb.calls);
    expect(q.ops.some((o) => o[0] === "or")).toBe(false);
    expect(String(opArgs(q, "select")?.[0])).toContain("task_assignees!inner");
    expect(has(q, "in", "task_assignees.user_id", ["k1"])).toBe(true);
    expect(has(q, "in", "status", ["done"])).toBe(true);
    expect(has(q, "gte", "completed_at", "2026-12-06T18:30:00.000Z")).toBe(true);
    expect(has(q, "lt", "completed_at", "2026-12-10T18:30:00.000Z")).toBe(true);

    const sb2 = withDb((c) => (c.table === "tasks" ? { data: [], count: 0 } : undefined));
    await runPlan(admin, plan({ overdue: true, platform: "android" }), TODAY);
    const q2 = taskCall(sb2.calls);
    expect(has(q2, "lt", "due_date", TODAY)).toBe(true);
    expect(has(q2, "eq", "task_targets.platform", "android")).toBe(true);
    expect(has(q2, "in", "status", ["todo", "in_progress", "in_review", "on_hold", "partial"])).toBe(true);
  });

  it("an unknown name runs no query at all", async () => {
    const sb = withDb(() => undefined);
    const out = await runPlan(admin, plan({ people: ["Ramesh"] }), TODAY);
    expect(sb.calls).toHaveLength(0);
    expect(out.tasks).toEqual([]);
  });

  it("meetings-only members get no tasks", async () => {
    const sb = withDb(() => undefined);
    const p = plan({});
    const out = await runPlan({ ...member, meetingsOnly: true }, p, TODAY);
    expect(out.tasks).toEqual([]);
    expect(sb.calls.some((c) => c.table === "tasks")).toBe(false);
  });

  it("members' meetings come from member_meetings, with decisions attached", async () => {
    const sb = withDb((c) => {
      if (c.rpc === "member_meetings") return { data: [{ id: "m1", title: "Weekly sync – 5 Dec", held_at: "2026-12-05T05:00:00Z", status: "finalized", notes: null, series: { id: "s1", name: "Weekly sync", color: "#000" } }] };
      if (c.table === "meeting_notes") return { data: [{ meeting_id: "m1", kind: "decision", body: "Ship 2.1 on Monday" }] };
    });
    const out = await runPlan(member, cleanPlan({ target: "meetings", series: ["weekly"], about: "decisions", limit: 1, date_to: TODAY }, ctx), TODAY);
    const call = sb.calls.find((c) => c.rpc === "member_meetings")!;
    expect(call.args).toEqual({ p_user: "me" });
    expect(has(call, "in", "series_id", ["s1"])).toBe(true);
    expect(sb.calls.some((c) => c.table === "meetings")).toBe(false);
    expect(out.meetings?.[0].points).toEqual([{ kind: "decision", body: "Ship 2.1 on Monday" }]);
    expect(out.answer).toBe("1 decision or action noted in “Weekly sync – 5 Dec”.");
  });

  it("messages search only the asker's chats and honour the sender", async () => {
    const sb = withDb((c) =>
      c.rpc === "chat_search"
        ? {
            data: [
              { id: "1", chat_id: "c", seq: 1, sender_id: "j1", body: "build is ready", created_at: "2026-12-09T05:00:00Z", parent_id: null },
              { id: "2", chat_id: "c", seq: 2, sender_id: "k1", body: "build failed", created_at: "2026-12-09T06:00:00Z", parent_id: null },
            ],
          }
        : undefined,
    );
    const out = await runPlan(member, cleanPlan({ target: "messages", people: ["Jay Joshi"], text: "build" }, ctx), TODAY);
    expect(sb.calls[0].args).toMatchObject({ p_user: "me", p_q: "build" });
    expect(out.messages?.map((m) => m.id)).toEqual(["1"]);

    const sb2 = withDb((c) => (c.table === "chat_members" ? { data: [{ chat_id: "c1" }] } : c.table === "chat_messages" ? { data: [] } : undefined));
    await runPlan(member, cleanPlan({ target: "messages", people: ["Kavy"], date_from: TODAY, date_to: TODAY }, ctx), TODAY);
    const q = sb2.calls.find((c) => c.table === "chat_messages")!;
    expect(has(sb2.calls.find((c) => c.table === "chat_members")!, "eq", "user_id", "me")).toBe(true);
    expect(has(q, "in", "chat_id", ["c1"])).toBe(true);
    expect(has(q, "in", "sender_id", ["k1"])).toBe(true);

    db.chatOff = true;
    const sb3 = withDb(() => undefined);
    const off = await runPlan(member, cleanPlan({ target: "messages", text: "build" }, ctx), TODAY);
    expect(off.messages).toEqual([]);
    expect(sb3.calls).toHaveLength(0);
  });
});

describe("topic search over tasks", () => {
  const T4 = { title: "Fix Member Portal Not Working Modules PF Apps", description: "Resolved Reset Password and Download UAN broken by the EPFO captcha." };
  const T20 = { title: "Fix Download Passbook Not Working", description: "" };
  const T9 = { title: "Design onboarding screens", description: "" };

  it("matches word forms and small typos, not unrelated words", () => {
    expect(wordMatches("fixed", "fix")).toBe(true);
    expect(wordMatches("membr", "member")).toBe(true);
    expect(wordMatches("portel", "portal")).toBe(true);
    expect(wordMatches("wrking", "working")).toBe(true);
    expect(wordMatches("modules", "module")).toBe(true);
    expect(wordMatches("portal", "postal")).toBe(true); // one letter: accepted as a typo
    expect(wordMatches("app", "api")).toBe(false); // short words must match exactly
    expect(wordMatches("member", "design")).toBe(false);
  });

  it("finds the task from a long question, a misspelt one, or the description's words", () => {
    const rows = [T9, T20, T4];
    expect(rankByTopic(rows, topicTerms("when member portal not working issue were fixed", []))[0]).toBe(T4);
    expect(rankByTopic(rows, topicTerms("membr portel nt wrking", []))[0]).toBe(T4);
    expect(rankByTopic(rows, topicTerms("captcha broke reset password", []))).toEqual([T4]);
    expect(rankByTopic(rows, topicTerms("member portal", ["epfo", "pf"]))).toEqual([T4]);
    expect(rankByTopic(rows, topicTerms("payment gateway", []))).toEqual([]);
  });

  it("a topic search with filters that finds nothing searches again without them", async () => {
    const sb = withDb((c) => (c.table === "tasks" ? { data: has(c, "eq", "type", "bug") ? [] : [{ task_card: { id: "t4", number: 4, status: "done", completed_at: "2026-10-28T03:43:11Z", ...T4 } }] } : undefined));
    const out = await runPlan(admin, plan({ text: "member portal not working", type: "bug" }), TODAY);
    expect(sb.calls.filter((c) => c.table === "tasks")).toHaveLength(2);
    expect(out.tasks?.map((t) => t.number)).toEqual([4]);
    expect(out.answer).toContain("None matched exactly");
    expect(out.answer).toContain("Best match: T-4");
    expect(out.answer).toContain("28 Oct 2026");
  });
});

describe("recording discussions", () => {
  const topics = [
    { at: 1472, topic: "factoTime testimonials and review collection", said: "Target users giving 5-star in-app ratings for video testimonials.", who: "Sir" },
    { at: 2160, topic: "Promo code changes in factoTime", said: "Only one promo code can be applied at a time.", who: null },
  ];
  const rec = { id: "r1", name: "Recording 1", meeting_id: "m1", created_at: "2026-12-03T10:00:00Z", meeting: { id: "m1", title: "Weekly · 3 Dec", held_at: "2026-12-03T09:00:00Z", series_id: "s1" } };

  it("Gujarati typed in English letters counts as a question", () => {
    expect(looksLikeQuestion("sir ee 5 star rating mate su kidhu hatu")).toBe(true);
    expect(looksLikeQuestion("promo code vishe kyare vaat thai")).toBe(true);
    expect(looksLikeQuestion("સ્ટાર રેટિંગ")).toBe(true);
    expect(looksLikeQuestion("promo code")).toBe(false);
  });

  it("a speaker is a word to look for, never an unknown person", () => {
    const p = cleanPlan({ target: "discussions", people: ["sir"], text: "5 star rating", keywords: ["rating", "review"] }, ctx);
    expect(p.target).toBe("discussions");
    expect(p.unknown).toEqual([]);
    expect(p.personIds).toEqual([]);
    expect(p.speakers).toEqual(["sir"]);
  });

  it("an app name is a word to look for, and a guessed date never hides the player's recording", () => {
    const p = cleanPlan({ target: "discussions", apps: ["Nowhere App"], text: "rating", date_from: TODAY, date_to: TODAY }, { ...ctx, recordingId: "r1" });
    expect(p.unknown).toEqual([]);
    expect(p.appIds).toEqual([]);
    expect(p.keywords).toContain("nowhere app");
    expect(p.dateFrom).toBeNull();
  });

  it("who said it: only that speaker's moments; a speaker alone lists what they said", async () => {
    withDb((c) => (c.table === "meeting_recordings" ? { data: [rec] } : c.table === "recording_transcripts" ? { data: [{ recording_id: "r1", pieces: [{ i: 0, topics }] }] } : undefined));
    const one = await runPlan(admin, cleanPlan({ target: "discussions", people: ["sir"] }, ctx), TODAY);
    expect(one.moments?.map((m) => m.at)).toEqual([1472]);
    const none = await runPlan(admin, cleanPlan({ target: "discussions", people: ["Kishanbhai"], text: "promo code" }, ctx), TODAY);
    expect(none.moments?.[0].at).toBe(2160);
    expect(none.answer).toContain("No moment is marked as said by kishanbhai");
  });

  it("reads the topic list column when it is there (no parts)", async () => {
    const sb = withDb((c) => (c.table === "meeting_recordings" ? { data: [rec] } : c.table === "recording_transcripts" ? { data: [{ recording_id: "r1", topics }] } : undefined));
    const out = await runPlan(admin, cleanPlan({ target: "discussions", text: "promo code" }, ctx), TODAY);
    expect(out.moments?.[0].at).toBe(2160);
    const reads = sb.calls.filter((c) => c.table === "recording_transcripts");
    expect(reads).toHaveLength(1);
    expect(has(reads[0], "eq", "status", "done")).toBe(true);
  });

  it("asked from a recording's player, the question is about that recording", () => {
    expect(cleanPlan({ target: "tasks", text: "rating" }, { ...ctx, recordingId: "r1" }).target).toBe("discussions");
  });

  it("finds the moment and answers with its time", async () => {
    const sb = withDb((c) => (c.table === "meeting_recordings" ? { data: [rec] } : c.table === "recording_transcripts" ? { data: [{ recording_id: "r1", pieces: [{ i: 0, topics }] }] } : undefined));
    const out = await runPlan(admin, cleanPlan({ target: "discussions", text: "5 star ratng", keywords: ["rating", "testimonial"] }, ctx), TODAY);
    expect(out.moments?.map((m) => m.at)).toEqual([1472]);
    expect(out.answer).toBe("At 24:32 in “Weekly · 3 Dec” — Sir: Target users giving 5-star in-app ratings for video testimonials.");
    expect(has(sb.calls.find((c) => c.table === "meeting_recordings")!, "eq", "status", "ready")).toBe(true);
  });

  it("members search only the recordings they may open", async () => {
    const sb = withDb((c) => (c.rpc === "member_recordings" ? { data: [] } : undefined));
    const out = await runPlan(member, cleanPlan({ target: "discussions", text: "promo code" }, ctx), TODAY);
    expect(sb.calls.find((c) => c.rpc === "member_recordings")?.args).toEqual({ p_user: "me" });
    expect(sb.calls.some((c) => c.table === "recording_transcripts")).toBe(false);
    expect(out.moments).toEqual([]);
  });

  it("clock labels", () => {
    expect(clockLabel(0)).toBe("0:00");
    expect(clockLabel(1472)).toBe("24:32");
    expect(clockLabel(3725)).toBe("1:02:05");
  });
});

describe("localPlan (Ask without the AI)", () => {
  const ctx = {
    today: "2026-12-18",
    meId: "me-id",
    people: [{ id: "me-id", name: "Sanket Santoki" }, { id: "k", name: "Kashish Patel" }],
    apps: [{ id: "app1", name: "InOut" }],
    series: [],
  };
  it("reads status, person and app from the words", () => {
    const p = localPlan("Which tasks are on hold for Kashish in InOut?", ctx);
    expect(p.target).toBe("tasks");
    expect(p.statuses).toContain("on_hold");
    expect(p.personIds).toEqual(["k"]);
    expect(p.appIds).toEqual(["app1"]);
    expect(p.unknown).toEqual([]);
  });
  it("my due today", () => {
    const p = localPlan("What's due today for me?", ctx);
    expect(p.personIds).toEqual(["me-id"]);
    expect(p.dueFrom).toBe("2026-12-18");
    expect(p.openOnly).toBe(true);
  });
  it("done this week starts on Monday", () => {
    const p = localPlan("What did I finish this week?", ctx);
    expect(p.statuses).toEqual(["done"]);
    expect(p.doneFrom).toBe("2026-12-14");
  });
  it("how many tasks completed this week: no topic, from Monday", () => {
    const p = localPlan("how many task i have completed in this week", ctx);
    expect(p.text).toBe("");
    expect(p.statuses).toEqual(["done"]);
    expect(p.doneFrom).toBe("2026-12-14");
    expect(p.personIds).toEqual(["me-id"]);
  });
  it("typo + these 2 weeks = this week and the one before", () => {
    const p = localPlan("how many task i have completd in these 2 weeks", ctx);
    expect(p.text).toBe("");
    expect(p.statuses).toEqual(["done"]);
    expect(p.doneFrom).toBe("2026-12-07");
  });
  it("last week is Monday to Sunday before", () => {
    const p = localPlan("tasks I finished last week", ctx);
    expect([p.doneFrom, p.doneTo]).toEqual(["2026-12-07", "2026-12-13"]);
  });
  it("meetings and discussions keep the topic", () => {
    expect(localPlan("What was decided in the last meeting?", ctx).target).toBe("meetings");
    const d = localPlan("When did we discuss the 5 star rating?", ctx);
    expect(d.target).toBe("discussions");
    expect(d.text).toContain("rating");
  });
});

describe("question words are never a topic", () => {
  it("drops a topic made only of question words", async () => {
    const { topicOnly } = await import("@/lib/ask");
    expect(topicOnly("many")).toBe("");
    expect(topicOnly("how many tasks completd")).toBe("");
    expect(topicOnly("these 2 weeks")).toBe("");
    expect(topicOnly("passbook")).toBe("passbook");
    expect(topicOnly("many ads")).toBe("many ads");
  });
});

describe("near words when nothing fits", () => {
  const rows = [
    { title: "Freshdesk support data analysis", description: "Auto-replies close queries" },
    { title: "Stripe support ticket response", description: "" },
    { title: "Play Store release", description: "" },
  ];
  it("freshchat finds the Freshdesk moments and names the near word", async () => {
    const { rankNear, topicTerms, nearLabel, nearWord } = await import("@/lib/ask");
    expect(nearWord("freshchat", "freshdesk")).toBe(true);
    expect(nearWord("release", "relax")).toBe(false);
    const n = rankNear(rows, topicTerms("freshchat", []));
    expect(n.rows.map((r) => r.title)).toEqual(["Freshdesk support data analysis"]);
    expect(nearLabel(n.near)).toBe("“Freshdesk”");
  });
  it("gives nothing when the word already fits or nothing is near", async () => {
    const { rankNear, topicTerms } = await import("@/lib/ask");
    expect(rankNear(rows, topicTerms("stripe", [])).rows).toEqual([]);
    expect(rankNear(rows, topicTerms("zoom", [])).rows).toEqual([]);
  });
});
