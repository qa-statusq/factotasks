import type { AppLite, MeetingNote, MeetingPack, TaskCard, TaskTarget, UserBrief } from "@/lib/types";

export const app = (id: string, name = id, color = "#111111"): AppLite => ({ id, name, color, icon_url: null });

export const user = (id: string, name: string, extra: Partial<UserBrief> = {}): UserBrief => ({
  id,
  name,
  first_name: name.split(" ")[0] ?? null,
  last_name: name.split(" ").slice(1).join(" ") || null,
  email: `${id}@example.test`,
  color: "#4f46e5",
  department: "other",
  is_active: true,
  ...extra,
});

export const target = (a: AppLite, platform: "android" | "ios" = "android", extra: Partial<TaskTarget> = {}): TaskTarget => ({
  app: a,
  platform,
  release: null,
  released_at: null,
  ...extra,
});

let n = 0;
export function task(extra: Partial<TaskCard> = {}): TaskCard {
  n++;
  return {
    id: `t${n}`,
    number: n,
    title: `Task ${n}`,
    description: null,
    status: "todo",
    priority: "medium",
    type: "feature",
    platform: null,
    due_date: null,
    labels: [],
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    status_since: "2026-11-01T00:00:00Z",
    started_at: null,
    completed_at: null,
    approved_at: null,
    active_seconds: 0,
    estimate_hours: null,
    requested_status: null,
    requested_at: null,
    request_note: null,
    requested_by: null,
    app: null,
    series: null,
    targets: [],
    general_apps: [],
    release_progress: { released: 0, total: 0 },
    assignees: [],
    created_by: null,
    comment_count: 0,
    attachment_count: 0,
    ...extra,
  };
}

export function note(extra: Partial<MeetingNote> = {}): MeetingNote {
  n++;
  return {
    id: `n${n}`,
    task_id: null,
    kind: "note",
    body: "note",
    link_url: null,
    link_label: null,
    created_at: "2026-11-01T00:00:00Z",
    author: null,
    about: null,
    task: null,
    ...extra,
  };
}

export function pack(extra: Partial<MeetingPack> = {}): MeetingPack {
  return {
    meeting: {
      id: "m1",
      title: "Weekly sync",
      held_at: "2026-11-26T05:30:00Z",
      notes: null,
      status: "open",
      finalized_at: null,
      series_id: null,
      auto_close: null,
      app_ids: [],
    } as unknown as MeetingPack["meeting"],
    series: null,
    pinned: [],
    previous_meeting: null,
    done: [],
    pending: [],
    carried: [],
    new: [],
    overdue: [],
    approvals: [],
    releases: [],
    people: [],
    apps: [],
    notes: [],
    ...extra,
  };
}

export const packApp = (a: AppLite) => ({ ...a, has_android: true, has_ios: true, done: 0, pending: 0, carried: 0 });
