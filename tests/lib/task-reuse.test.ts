import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, opArgs, type Call } from "../helpers/fake-supabase";
import { itemRef } from "@/lib/task-drafts";

const REC = "0b0f7a52-1111-4222-8333-444455556666";
const TASK = "1b0f7a52-1111-4222-8333-444455556666";
const MEET = "2b0f7a52-1111-4222-8333-444455556666";
const ME = "3b0f7a52-1111-4222-8333-444455556666";
const OTHER = "4b0f7a52-1111-4222-8333-444455556666";
const st = vi.hoisted(() => ({ sb: null as null | ReturnType<typeof import("../helpers/fake-supabase").fakeSupabase>, sees: true, edits: false, held: true, edit: vi.fn(), notify: vi.fn() }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (f: () => unknown) => f() }));
vi.mock("@/lib/supabase", () => ({ getSupabase: () => st.sb!.client }));
vi.mock("@/lib/guard", () => ({ requireAccessUser: async () => ({ uid: ME, role: "member", email: "m@x", firstName: "Asha", lastName: "Patel", tv: 0, mc: false }) }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: async () => null }));
vi.mock("@/lib/visibility", () => ({ canSeeTask: async () => st.sees }));
vi.mock("@/lib/task-access", () => ({ canEditTask: () => st.edits }));
vi.mock("@/lib/tasks", () => ({ involved: () => [OTHER], loadCard: async () => ({ id: TASK }), loadOwnership: async () => ({ number: 58, title: "Add session recording", assignee_ids: [OTHER], created_by: OTHER }), meetingNotHeldYet: async () => !st.held, validateTaskRefs: async () => null }));
vi.mock("@/lib/task-edits", () => ({ applyTaskEdit: st.edit }));
vi.mock("@/lib/meetings", () => ({ loadMeeting: async () => ({ id: MEET, title: "Weekly", held_at: "2026-12-17T06:00:00Z", series_id: "s1" }) }));
vi.mock("@/lib/series-access", () => ({ canAccessMeeting: async () => true }));
vi.mock("@/lib/activity", () => ({ logActivity: async () => {} }));
vi.mock("@/lib/notify", () => ({ notifyUsers: st.notify }));

import { POST } from "@/app/api/tasks/[id]/reuse/route";

const text = "Put session recording in every app.";
const ref = itemRef({ recording_id: REC, index: 0, text });
let calls: Call[] = [];
const call = (table: string, op: string) => calls.find((c) => c.table === table && c.ops.some((o) => o[0] === op));
const post = (body: unknown) => (POST as unknown as (r: Request, c: unknown) => Promise<Response>)(new Request("http://localhost/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: TASK }) });
let no070 = false;
beforeEach(() => {
  Object.assign(st, { sees: true, edits: false, held: true });
  st.edit.mockReset();
  st.notify.mockReset();
  no070 = false;
  calls = [];
  st.sb = fakeSupabase((c) => {
    calls.push(c);
    if (c.table === "tasks") return { data: { title: "Add session recording", description: null, series_id: null } };
    if (c.table === "meeting_tasks" && no070 && (opArgs(c, "upsert")?.[0] as { given?: boolean }).given) return { error: { message: "Could not find the 'given' column" } };
    if (c.table === "recording_transcripts") return c.ops.some((o) => o[0] === "update") ? { data: [{ recording_id: REC }] } : { data: { action_items: [{ text, owner: null }], updated_at: "x" } };
    return {};
  });
});

describe("Use this task", () => {
  it("counts as given in the meeting, notes the action item and comments what is new", async () => {
    const r = await post({ title: "Put session recording in every app", description: "", meeting_id: MEET, action_ref: ref });
    expect(r.status).toBe(200);
    expect(opArgs(call("meeting_tasks", "upsert")!, "upsert")?.[0]).toMatchObject({ meeting_id: MEET, task_id: TASK, given: true });
    expect(opArgs(call("recording_transcripts", "update")!, "update")?.[0]).toMatchObject({ action_items: [{ task_number: 58 }] });
    expect((opArgs(call("task_comments", "insert")!, "insert")?.[0] as { body: string }).body).toContain("Given again in “Weekly”");
    expect(st.notify).toHaveBeenCalledTimes(1);
  });
  it("still links the task before the database update", async () => {
    no070 = true;
    expect((await post({ title: "x y", meeting_id: MEET })).status).toBe(200);
    expect(calls.filter((c) => c.table === "meeting_tasks")).toHaveLength(2);
  });
  it("a member may add themselves, not others", async () => {
    const r = await post({ title: "Add session recording", add_ids: [ME, "5b0f7a52-1111-4222-8333-444455556666"] });
    expect(((await r.json()) as { left_out: number }).left_out).toBe(1);
    expect(st.edit.mock.calls[0][4]).toEqual([OTHER, ME]);
  });
  it("nothing new, no meeting: no comment and nobody is told", async () => {
    await post({ title: "Add session recording" });
    expect(call("task_comments", "insert")).toBeUndefined();
    expect(st.notify).not.toHaveBeenCalled();
  });
  it("a task they can't open is not found", async () => {
    st.sees = false;
    expect((await post({ title: "x" })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});
