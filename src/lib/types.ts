import type { AppRole, Department, NoteKind, Platform, Priority, ReleaseStatus, TaskStatus, TaskType } from "./domain";

/** Shape returned by the SQL `user_brief()` helper — one consistent person
 * object everywhere (assignees, authors, approvers, directory rows). */
export interface UserBrief {
  id: string;
  name: string;
  first_name: string | null;
  last_name: string | null;
  email: string;
  color: string;
  department: Department;
  is_active: boolean;
}

export interface AppLite {
  id: string;
  name: string;
  color: string;
  /** Main tile (Android first, else iOS). */
  icon_url?: string | null;
  /** The Play icon and the App Store artwork, shown where that platform is meant. */
  icon_android_url?: string | null;
  icon_ios_url?: string | null;
  has_android?: boolean;
  has_ios?: boolean;
}

interface ReleaseLite {
  id: string;
  version_name: string;
  platform: "android" | "ios";
  status: ReleaseStatus;
  planned_date?: string | null;
}

/** One place a task ships: an app on a platform, through its own release. */
export interface TaskTarget {
  app: AppLite;
  platform: "android" | "ios";
  release: ReleaseLite | null;
  released_at: string | null;
}

/** Shape returned by the SQL `task_card()` helper (lists, dashboard, MOM). */
export interface TaskCard {
  id: string;
  number: number;
  title: string;
  /** First 600 chars (lists, meeting deck). The detail page has the full text. */
  description?: string | null;
  status: TaskStatus;
  priority: Priority;
  type: TaskType;
  platform: Platform | null;
  due_date: string | null;
  labels: string[];
  /** (063) Zoho task IDs (FH-T245); missing before 063. */
  zoho_ids?: string[];
  created_at: string;
  updated_at: string;
  status_since: string;
  started_at: string | null;
  completed_at: string | null;
  approved_at: string | null;
  active_seconds: number;
  estimate_hours: number | null;
  requested_status: TaskStatus | null;
  requested_at: string | null;
  request_note: string | null;
  requested_by: UserBrief | null;
  app: AppLite | null;
  /** Attached to a meeting series: shows on that series' meetings until done. */
  series: { id: string; name: string; color: string } | null;
  /** Every app × platform the task must land on; empty = general task. */
  targets: TaskTarget[];
  /** (036) A general task's apps — no platform, never released (empty for app tasks). */
  general_apps?: AppLite[];
  release_progress: { released: number; total: number };
  assignees: UserBrief[];
  created_by: UserBrief | null;
  comment_count: number;
  attachment_count: number;
  /** MOM only: how many earlier meetings this pending task has been through. */
  carry?: number;
  /** Pinned to the meeting by hand (meeting packs only). */
  pinned?: boolean;
}

interface StatusLogEntry {
  id: string;
  kind: "change" | "request" | "approve" | "reject" | "withdraw";
  from_status: TaskStatus | null;
  to_status: TaskStatus | null;
  note: string | null;
  created_at: string;
  actor: UserBrief | null;
}

export interface TaskComment {
  id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  author: UserBrief | null;
}

/** A meeting's file: a task-style attachment plus the note asked when it was added, and its upload (item). */
export interface MeetingFile extends TaskAttachment {
  note: string | null;
  group_id: string;
}

export interface TaskAttachment {
  id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  created_at: string;
  uploaded_by: UserBrief | null;
}

interface TaskMeetingLink {
  id: string;
  title: string;
  held_at: string;
  status: "open" | "finalized";
  series: { name: string; color: string } | null;
}

interface TaskMeetingNote {
  id: string;
  kind: NoteKind;
  body: string;
  link_url: string | null;
  link_label: string | null;
  created_at: string;
  author: UserBrief | null;
  meeting: { id: string; title: string; held_at: string };
}

/** Full task for the detail screen: the card plus everything hanging off it. */
export interface TaskDetail extends TaskCard {
  description: string | null;
  approved_by: UserBrief | null;
  log: StatusLogEntry[];
  comments: TaskComment[];
  attachments: TaskAttachment[];
  /** (065) Large files the storage cleanup removed long after the task closed (names only). */
  removed_files?: { id: string; file_name: string; size_bytes: number; removed_at: string }[];
  /** (068) A member's edit waiting for an admin, old → new per field. */
  pending_edit?: TaskEditRequest | null;
  meeting_notes: TaskMeetingNote[];
  /** Meetings this task is pinned to, newest first. */
  meetings: TaskMeetingLink[];
  /** (041) The meeting the task was given in, when the caller can open it. */
  origin_meeting?: { id: string; title: string; held_at: string } | null;
  /** What THIS caller may do (computed server-side from the real rules). */
  can: { edit: boolean; delete: boolean; status: boolean; approve: boolean };
}

export interface AppOverview {
  id: string;
  name: string;
  description: string | null;
  kind: "b2c" | "b2b";
  status: "active" | "maintenance" | "archived";
  has_android: boolean;
  has_ios: boolean;
  android_package: string | null;
  ios_bundle_id: string | null;
  appstore_url: string | null;
  color: string;
  icon_url: string | null;
  icon_android_url?: string | null;
  icon_ios_url?: string | null;
  /** Hand-arranged position (Apps → Arrange); lists arrive sorted by it. */
  sort_order?: number;
  created_at: string;
  updated_at: string;
  open_tasks: number;
  in_progress: number;
  overdue: number;
  done_week: number;
  members: { user: UserBrief; app_role: AppRole }[];
  latest_android: { id: string; version_name: string; released_at: string | null } | null;
  latest_ios: { id: string; version_name: string; released_at: string | null } | null;
  next_release: { id: string; version_name: string; platform: "android" | "ios"; status: ReleaseStatus; planned_date: string | null } | null;
}

export interface Release {
  id: string;
  app_id: string;
  platform: "android" | "ios";
  version_name: string;
  build_number: string | null;
  status: ReleaseStatus;
  planned_date: string | null;
  released_at: string | null;
  description: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: UserBrief | null;
  app?: AppLite;
  task_count?: number;
  done_count?: number;
  /** Tasks linked to this version (lite), newest number last. */
  tasks?: ReleaseTaskLite[];
  /** A member asked for "released" and an admin hasn't decided yet. */
  requested_status: "released" | null;
  requested_by: UserBrief | null;
  requested_at: string | null;
  request_note: string | null;
}

/** A member's new version, or change to a version's task list, waiting for an admin (067). */
/** One field of a waiting task edit: what it is now → what was asked (068). */
export interface TaskEditChange {
  field: string;
  label: string;
  kind: "text" | "date" | "list";
  from: string | string[] | null;
  to: string | string[] | null;
}

/** A member's edit to a task waiting for an admin (068). */
export interface TaskEditRequest {
  task: TaskCard;
  changes: TaskEditChange[];
  note: string | null;
  requested_by: UserBrief | null;
  requested_at: string;
}

export interface ReleaseRequest {
  id: string;
  kind: "create" | "edit";
  app: { id: string; name: string; color: string; icon_url: string | null } | null;
  platform: "android" | "ios";
  version_name: string;
  /** create: the fields asked for. */
  fields: { build_number?: string | null; status?: Release["status"]; planned_date?: string | null; description?: string | null; notes?: string | null };
  /** The full task list asked for. */
  tasks: ReleaseTaskLite[];
  /** edit: the version as it is now, and what the request adds / takes out. */
  release: Release | null;
  added: ReleaseTaskLite[];
  removed: ReleaseTaskLite[];
  note: string | null;
  requested_by: UserBrief | null;
  requested_at: string;
}

export interface ReleaseTaskLite {
  id: string;
  number: number;
  title: string;
  status: TaskStatus;
  description?: string | null;
  /** When this version shipped the task's target (null until released). */
  released_at?: string | null;
}

export interface TeamMember extends UserBrief {
  role: "admin" | "member";
  title: string | null;
  created_at: string;
  /** Admin-only facts; absent for members. */
  last_login_at?: string | null;
  must_change_password?: boolean;
  /** (037) Admin-only: sees Meetings + Recordings only. */
  meetings_only?: boolean;
  open?: number;
  in_progress?: number;
  overdue?: number;
  done_week?: number;
  apps: { id: string; name: string; color: string; icon_url?: string | null; app_role: AppRole }[];
}

export interface DashboardPack {
  counts: {
    my_open: number;
    my_in_progress: number;
    my_due_week: number;
    my_overdue: number;
    my_awaiting: number;
    my_done_week: number;
    team_open: number;
    team_in_progress: number;
    team_on_hold: number;
    team_overdue: number;
    team_done_week: number;
    approvals: number;
  };
  my_tasks: TaskCard[];
  approvals: TaskCard[];
  due_soon: TaskCard[];
  recent_done: TaskCard[];
  releases: {
    id: string;
    app: AppLite;
    platform: "android" | "ios";
    version_name: string;
    status: ReleaseStatus;
    planned_date: string | null;
    released_at: string | null;
  }[];
}

export interface MeetingSeries {
  id: string;
  name: string;
  color: string;
  /** Default scope for new meetings of this series; empty = every app. */
  app_ids: string[];
  /** Presentation order of apps (ids); unlisted apps follow alphabetically. */
  app_order?: string[];
  /** (members' copy) Limited to some apps — the list then holds only the ones they may see. */
  scoped?: boolean;
  /** (021) Meetings of the series close by themselves after their day. */
  auto_close?: boolean;
  /** (036) Repeats weekly: 1 = Monday … 7 = Sunday (null = no), at this India time ('HH:MM'). Created the day before. */
  recur_weekday?: number | null;
  recur_time?: string | null;
  /** (021) Team members who take part (admins only see this). */
  member_ids?: string[];
  /** (041) Members who may edit and finalize the MOM draft (admins only see this). */
  mom_editor_ids?: string[];
  /** (048) The MOM format: timeline (completion dates…) or points ("Topic: …", no dates). */
  mom_template?: "timeline" | "points";
  created_at?: string;
  /** Rollups from the list endpoint. */
  meeting_count?: number;
  last_held_at?: string | null;
  open_meeting_id?: string | null;
}

export interface Meeting {
  id: string;
  title: string;
  held_at: string;
  notes: string | null;
  status: "open" | "finalized";
  finalized_at: string | null;
  created_at: string;
  created_by?: UserBrief | null;
  note_count?: number;
  series_id?: string | null;
  series?: { id: string; name: string; color: string } | null;
  /** (021) null = follow the series' auto_close. */
  auto_close?: boolean | null;
  /** Scope: empty = every app. A member's meeting pack lists only the apps they may see (028). */
  app_ids?: string[];
  /** (028, meeting pack) Limited to some apps — read this, not app_ids.length, to tell "every app" apart. */
  scoped?: boolean;
  /** (038, admins) A one-time meeting's people (series_id null). */
  member_ids?: string[];
  /** (041, admins) A one-time meeting's MOM editors. */
  mom_editor_ids?: string[];
}

export interface MeetingNote {
  id: string;
  task_id: string | null;
  kind: NoteKind;
  body: string;
  /** A finding, document or ticket behind the note; opens in a new tab. */
  link_url: string | null;
  /** Button text for the link; "Click here" when empty. */
  link_label: string | null;
  created_at: string;
  author: UserBrief | null;
  about: UserBrief | null;
  task: { id: string; number: number; title: string; status: TaskStatus } | null;
}

/** A screen + mic recording of a presented meeting, stored on the team's Google Shared Drive. */
export interface Recording {
  id: string;
  meeting_id: string;
  name: string;
  mime: string;
  size_bytes: number;
  duration_sec: number | null;
  status: "uploading" | "ready" | "failed";
  drive_file_id: string | null;
  created_at: string;
  updated_at: string;
  recorder: UserBrief | null;
  meeting: { id: string; title: string; held_at: string; status: "open" | "finalized"; series: { id: string; name: string; color: string } | null } | null;
  /** (041) Its action items: being made, ready, stopped with a problem, or none yet (null). */
  transcript_status?: "running" | "done" | "failed" | null;
  /** E-mail addresses given access (only sent to people who may manage it). */
  shares: RecordingShare[];
  /** (065) Never removed by the storage cleanup. */
  keep?: boolean;
  /** (065) When the 7-day notice went out (the video goes a week later); null = none. */
  cleanup_warned_at?: string | null;
  /** (065) When the cleanup removed the video (the recording, action items and topics stay). */
  video_removed_at?: string | null;
}

export interface RecordingShare {
  id: string;
  email: string;
  message: string | null;
  created_at: string;
  sharer: UserBrief | null;
}

export interface MeetingPack {
  /** Exactly the meeting fields meeting_pack sends (no created_at / series / note_count). */
  meeting: Pick<Meeting, "id" | "title" | "held_at" | "notes" | "status" | "finalized_at" | "series_id" | "auto_close" | "app_ids" | "scoped" | "member_ids" | "mom_editor_ids">;
  series: { id: string; name: string; color: string; app_order?: string[] } | null;
  /** Ids of tasks pinned to this meeting. */
  pinned: string[];
  previous_meeting: string | null;
  done: TaskCard[];
  pending: TaskCard[];
  /** Ids of pending tasks carried from an earlier meeting / created this window / past due. */
  carried: string[];
  new: string[];
  overdue: string[];
  approvals: TaskCard[];
  releases: (DashboardPack["releases"][number] & { build_number: string | null; description: string | null; tasks?: TaskCard[] })[];
  people: (UserBrief & { done: number; pending: number; in_progress: number; carried: number; overdue: number })[];
  apps: { id: string; name: string; color: string; icon_url?: string | null; has_android: boolean; has_ios: boolean; done: number; pending: number; carried: number }[];
  notes: MeetingNote[];
  /** Tasks of the covered apps that don't belong to this (series) meeting — attached to another series
   * or to none. Shown apart; never counted in the figures above. Empty for a one-time meeting. */
  others?: { pending: TaskCard[]; done: TaskCard[] };
}

/** A meeting pack with the workspace name, as the deck and the printed minutes use it. */
export type DeckPack = MeetingPack & { workspace_name: string };

export interface Notification {
  id: string;
  kind: string;
  task_id: string | null;
  message: string;
  /** (060) Where a row without a task leads (a path in the panel), else null. */
  url?: string | null;
  read_at: string | null;
  created_at: string;
  actor: UserBrief | null;
  task: { id: string; number: number; title: string; status?: string } | null;
}

export interface Me {
  id: string;
  email: string;
  role: "admin" | "member";
  first_name: string | null;
  last_name: string | null;
  department: Department;
  title: string | null;
  color: string;
  /** Small UI preferences, per person (see lib/use-pref). */
  prefs?: Record<string, string | number | boolean>;
  /** (021) Meeting series this person takes part in (members); admins see every series anyway. */
  series_ids?: string[];
  /** (038) One-time meetings (no series) this member was added to. */
  meeting_ids?: string[];
  /** (037) A member who only takes part in meetings: the panel shows Meetings + Recordings only. */
  meetings_only?: boolean;
  /** Chat is open to this person (Settings → Chat). Absent = yes. */
  chat?: boolean;
}

/** (041) An AI action item heard in a recording. */
export interface TranscriptActionItem {
  /** "task" (something to do) or "decision"; older items have none (a task). */
  kind?: "task" | "decision";
  /** The point as one plain sentence (the list shown under a recording). */
  text: string;
  /** Tasks: a short task title (imperative). Older items have none — use `text`. */
  title?: string;
  /** Tasks: 1–3 sentences of context (what exactly, where, details heard). Older items have none — "". */
  description?: string;
  /** Tasks: the task type the AI suggests. Older items have none. */
  type?: TaskType;
  /** Tasks: "app" = a change to the app itself (ships in its next release); "general" = everything else. */
  scope?: "app" | "general";
  /** The one app the point is about, when it clearly is (always one of the meeting's apps); else null. */
  app?: string | null;
  owner: string | null;
  /** The words that gave the task to its owner ("Name bhai, tame joi lejo"): without them no owner is shown. */
  owner_said?: string | null;
  due: string | null;
  /** The task it became or was already (its T-number), set when it is added or linked. */
  task_number?: number | null;
}

/** (041) A recording's transcript as the panel shows it. */
/** One topic of a recording: when it starts (seconds from the recording's start) and what was said. */
export interface RecordingTopic {
  at: number;
  topic: string;
  said: string;
  /** Who made the main point, only when it was clear ("Sir", a named person). */
  who: string | null;
}

export interface RecordingTranscript {
  recording_id: string;
  status: "running" | "done" | "failed";
  piece_sec: number;
  /** Pieces the recording is cut into. */
  total: number;
  /** Pieces transcribed so far. */
  done: number;
  /** Points found so far (while running) or the final merged list (once done). */
  action_items: TranscriptActionItem[];
  /** What was discussed when, in order (from the same listening). null = not indexed yet (older recordings are filled in later). */
  topics: RecordingTopic[] | null;
  /** While running: a retry note ("Google was busy — trying part 2 again (try 3 of 5)"). */
  note?: string | null;
  error: string | null;
  updated_at: string;
}
