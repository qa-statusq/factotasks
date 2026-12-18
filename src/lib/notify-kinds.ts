/**
 * The kinds of notification the panel sends, grouped the way people choose what
 * reaches their devices (Profile → Browser notifications). The in-app Inbox
 * always keeps everything; these choices only decide which ones also push.
 * Shared by the server (filtering pushes) and the Profile screen (the switches).
 */
export const NOTIFY_CATEGORIES = [
  { key: "assigned", label: "Assigned to me", hint: "A task is given to you", kinds: ["task.assigned"], urgent: true },
  { key: "approvals", label: "Approvals", hint: "Requests waiting for you, and decisions on yours", kinds: ["task.requested", "release.requested", "task.approved", "task.rejected", "release.approved", "release.rejected"], urgent: true },
  { key: "comments", label: "Comments and meeting notes", hint: "Someone comments, attaches a file or notes something on your task", kinds: ["task.comment", "task.attachment", "task.mom", "meeting.note", "meeting.schedule"], urgent: true },
  { key: "reminders", label: "Due-date reminders", hint: "Your open task is due tomorrow or overdue", kinds: ["task.due"], urgent: true },
  { key: "nudges", label: "Check-ins on quiet tasks", hint: "A task you're working on has had no update for a few working days", kinds: ["task.stale"], urgent: false },
  { key: "my_day", label: "My day summary", hint: "Each weekday morning: what's due, overdue, waiting on you and today's meetings. Off also leaves it out of your Inbox", kinds: ["my.day"], urgent: false },
  { key: "standup", label: "Standup", hint: "Weekday mornings: a nudge to say what you're on today (when the standup is turned on); admins also hear when someone is blocked", kinds: ["standup.ask", "standup.blocker"], urgent: false },
  { key: "status", label: "Status changes on my tasks", hint: "Someone else moves or removes a task you are on", kinds: ["task.status", "task.deleted"], urgent: false },
  { key: "releases", label: "Releases of my apps", hint: "A version of an app you work on ships, or the store has one that isn't logged yet", kinds: ["release.released", "release.store_ahead", "release.vitals"], urgent: false },
  { key: "storage", label: "Storage cleanup", hint: "A week before an old recording's video (yours, or any for admins) or a large file of a long-closed task is removed", kinds: ["storage.cleanup"], urgent: true },
] as const;

const BY_KIND = new Map<string, (typeof NOTIFY_CATEGORIES)[number]>();
for (const c of NOTIFY_CATEGORIES) for (const k of c.kinds) BY_KIND.set(k, c);

/** The category a notification kind belongs to (unknown kinds count as urgent, on by default). */
export function categoryOf(kind: string): { key: string; urgent: boolean } {
  const c = BY_KIND.get(kind);
  return c ? { key: c.key, urgent: c.urgent } : { key: "other", urgent: true };
}

/** The users.prefs key that turns a category's pushes off when set to false. */
export const notifyPrefKey = (category: string) => `notify.${category}`;
