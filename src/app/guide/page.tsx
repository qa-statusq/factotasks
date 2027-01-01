import type { Metadata } from "next";
import Link from "next/link";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/misc";
import { WORK_SCHEDULE_TEXT } from "@/lib/work-time";

export const metadata: Metadata = { title: "Help & guide" };

const SECTIONS: { title: string; items: { q: string; a: React.ReactNode }[] }[] = [
  {
    title: "Tasks",
    items: [
      { q: "Creating a task", a: <>Press <kbd>c</kbd> anywhere, or use <b>New task</b>. Pick the app (or leave it General), the platform, who&rsquo;s on it and a due date. Labels are free-form tags (<i>crash</i>, <i>onboarding</i>).</> },
      { q: "The same task twice", a: <>While you add a task, the panel compares it by meaning with the open tasks and the ones done in the last 30 days that you can see. If one matches, choose <b>Use</b> that task (nothing new is made; what you wrote is added to it as a comment, and in a meeting it joins that meeting&rsquo;s list) or <b>Create a new one anyway</b>. Action items, voice tasks and <b>Make a task</b> in chat are checked the same way.</> },
      { q: "Changing status", a: <>Open the task and use the <b>Status</b> box. Admins apply directly. For members, moving to <b>Done</b> (or Cancelled) is sent to an admin for review under the default policy — the task shows an &ldquo;awaiting approval&rdquo; badge until then. Everything else applies immediately.</> },
      { q: "Approvals", a: <>Admins see pending requests on the Dashboard and under <Link href="/approvals" className="text-brand-700">Approvals</Link>. <b>Approve</b> applies the status and records completion at the time the member asked. <b>Send back</b> clears the request with a note; the member is notified.</> },
      { q: "Time tracking", a: <>Every task records when it was created, first started, completed and approved. Durations count <b>working time</b> only ({WORK_SCHEDULE_TEXT}), so <b>1d</b> is one working day of 9 hours. <b>Active time</b> only counts time spent in <i>In progress</i> — pauses on hold don&rsquo;t count. <b>Lead time</b> is creation to completion. Due dates and &ldquo;overdue&rdquo; count calendar days.</> },
      { q: "Attachments", a: <>Drop screenshots, recordings, logs or builds onto a task. Images are downscaled in your browser before upload (a 4 MB screenshot becomes ~250 KB). Files are private to the panel and open from the task page only.</> },
    ],
  },
  {
    title: "Apps & releases",
    items: [
      { q: "Apps", a: <>An app ships on Android, iOS or both. Admins add apps and assign the people working on each; a person&rsquo;s part on an app follows their department. <b>Arrange</b> on the Apps screen sets the order every list and meeting deck uses (a series can set its own under Meetings → Series).</> },
      { q: "Analytics", a: <>Pick any date range: throughput per week or month, on-time delivery, cycle time and open-work age, per-app and per-person delivery, release cadence and slip, and what the meetings decided. Members see their own apps; admins the whole team.</> },
      { q: "Releases", a: <>Log every version per platform on the app&rsquo;s <b>Releases</b> tab: planned date, status (planned → in progress → testing → submitted → released), what&rsquo;s in it, and internal notes. Tick the tasks that ship in it when you add or edit the release; its sheet shows how many are done.</> },
    ],
  },
  {
    title: "Weekly meeting (MOM)",
    items: [
      { q: "How it works", a: <>Under <Link href="/meetings" className="text-brand-700">Meetings</Link>, an admin creates a meeting: pick its <b>series</b> (weekly sync, a release review, a management review…) and set the date and time you actually meet; the series decides which apps it covers. It gathers everything in scope since the previous meeting <i>of that series</i>, app by app: what got done, what&rsquo;s still open (with how many meetings it has been carried through), and releases. While the meeting is open it keeps updating to the minute.</> },
      { q: "Meetings & general tasks", a: <>An app task reaches every meeting whose scope covers its app. A general task reaches a meeting only when it is attached to a meeting series (New/Edit task → <b>Meeting</b>) or added to one meeting by hand. Attached tasks carry forward on that series like app tasks until they are done.</> },
      { q: "What members see", a: <>A member&rsquo;s panel covers the apps they belong to: those apps, their releases and tasks, plus the general tasks they are assigned to or created. A general task is private to the people on it. Approvals, activity, settings and per-person analytics are for admins. A member added to a meeting series (Meetings → Series → People) also sees that series&rsquo; meetings and recordings: they can present, print, record and add tasks to a meeting, and change the status of their own tasks there. Add people to an app from its page, or to a series from its settings, to widen what they see.</> },
      { q: "Series & scope", a: <>Different kinds of meetings don&rsquo;t interfere: a FactoTime review on Tuesday never shortens Thursday&rsquo;s weekly sync, and carry-forward is counted within each series. Any task can be <b>added to a meeting</b> by hand — from the meeting page (Add task) or from the task page — and the same task can sit in several meetings, each with its own notes.</> },
      { q: "Releases & tasks", a: <>When you add or edit a release, tick the tasks that ship in it. Marking the version <b>Released</b> marks those tasks done on the release date — directly for admins, or after an admin approves when the policy asks for it; the approval shows exactly which tasks will close. The version, its tasks and their descriptions appear in meetings and minutes. Any task&rsquo;s status can still be changed by hand from its pill.</> },
      { q: "Present & print", a: <><b>Present</b> opens the deck full-screen (arrow keys, F for full screen, Esc to leave). <b>Print</b> opens the minutes as an A4 document in a new tab and brings up the print dialog, so you can print or save a PDF.</> },
      { q: "Minutes & closing", a: <>Admins add notes against any task (note, decision, action item, blocker, with an optional link) or general minutes; notes also appear on the task page. <b>Close meeting</b> locks the minutes as they stood — open tasks aren&rsquo;t affected and simply carry into the next meeting. By default a meeting also closes by itself at the end of its day; a series, or one meeting under <b>Edit meeting</b>, can be set to stay open until closed by hand.</> },
      { q: "Recording", a: <>On the day of the meeting, <b>Record meeting</b> (on the meeting page or while presenting) records the whole screen with audio, or audio only, and saves it as it goes. Only <b>Stop</b> ends it: without internet it is kept on your device and sent later, if the page closes the rest is saved the next time you open FactoTasks in the same browser, and if screen sharing stops your microphone goes on and you can share again. On a phone the screen stays on while it records; don&rsquo;t lock the phone. Recordings live under <Link href="/recordings" className="text-brand-700">Recordings</Link> and on their meeting. Everyone in the series watches them there; admins can also download, rename, delete and share one with any e-mail address.</> },
      { q: "Sharing a recording", a: <>Press <b>Share</b> on a recording to share all of it, or the small arrow beside a discussion point to share only that point, up to where the next one starts; <b>Change time</b> adjusts it. Share on <Link href="/decisions" className="text-brand-700">Decisions</Link> and beside Jugnu&rsquo;s recording results starts with that point. Pick one or more chats or people and press <b>Send</b>: the video plays right in the chat, for everyone who can open the recording. For people outside, admins can make a <b>Public link</b> that works for 7, 30 or 90 days or until it is turned off. The whole recording&rsquo;s link is ready at once and shows everything in it; one point (up to 5 minutes, in Chrome or Edge on a computer) is cut into its own clip, which takes as long as the part itself. <b>Email</b> gives the whole recording only to the addresses you enter.</> },
    ],
  },
  {
    title: "Chat",
    items: [
      { q: "Chats and groups", a: <>Open <Link href="/chat" className="text-brand-700">Chat</Link> (or press <kbd>g</kbd> then <kbd>c</kbd>). <b>New chat</b> starts a one-to-one chat or a group — anyone can make a group; its owner and admins add or remove people. Every app has its own group with exactly the app&rsquo;s members: joining or leaving the app joins or leaves the group. Only the people in a chat can read it, and messages and files are kept for 3 months.</> },
      { q: "Quick chat", a: <>On a computer, the <b>Quick chat</b> bar in the bottom-right corner of every page opens your chats without leaving what you&rsquo;re doing (or press <kbd>Alt</kbd>+<kbd>Q</kbd>). Filter by All, Unread, People, Groups or Apps; a chat opens in a small window beside it, <b>–</b> folds it into a tab and the arrow opens it on the Chat page.</> },
      { q: "Writing", a: <>On a computer <kbd>Enter</kbd> sends and <kbd>Shift</kbd>+<kbd>Enter</kbd> starts a new line; on a phone use the send button. Type <kbd>@</kbd> to mention someone (they&rsquo;re notified even in a muted chat); <b>@all</b> reaches everyone in the chat. Attach files up to 500 MB by the paperclip, a paste or a drop, or tap the microphone for a voice note (up to 2 minutes). Write <b>T-126</b> and everyone who can see that task gets its live card.</> },
      { q: "On a message", a: <>Point at a message (on a phone, hold it) to react, <b>Reply</b> quoting it (on a phone, swipe it to the right), reply in a thread, pin it to the chat, copy it, or <b>Make a task</b> from it — the task form opens with the message, its files are copied onto the task and a comment links back. Your own messages can be edited for 24 hours (or press <kbd>↑</kbd> in an empty box) and deleted. Ticks show where your message is: one grey = sent, two grey = delivered, two blue = read; <b>Info</b> on your message shows the exact times (for each person in a group).</> },
      { q: "Tasks, apps and meetings", a: <><b>Share in chat</b> on a task page sends it to any chat. An app&rsquo;s group shows its next version and hears when one goes live. <b>Discuss in chat</b> on a meeting opens one group for that meeting&rsquo;s people.</> },
      { q: "Finding things", a: <>Search the chat list for words in any of your chats, or the 🔍 in a chat to search inside it — a result jumps to the message. The chat&rsquo;s details hold its pinned messages, files and links. <kbd>Ctrl</kbd>+<kbd>K</kbd> on any page searches chats, people, messages and files (filters for each); <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> to the next unread chat.</> },
      { q: "Notifications", a: <>A new message notifies you on your devices unless you have that chat open. In a chat&rsquo;s details choose <b>All</b>, <b>Mentions</b> or <b>Off</b>, mute it for a while, or pin it to the top of your list. Muted chats don&rsquo;t count in the badge unless someone mentions you.</> },
    ],
  },
  {
    title: "Team & account",
    items: [
      { q: "Adding people", a: <>Admins add teammates under <Link href="/team" className="text-brand-700">People</Link> with a temporary password. On first sign-in they set their own. Deactivate someone to keep their history but stop sign-ins.</> },
      { q: "Roles", a: <><b>Admin</b> manages apps, people, meetings and settings, and approves status changes and releases. <b>Member</b> creates and works on tasks, comments, attaches files, logs releases for their apps, and takes part in the meeting series they are added to.</> },
      { q: "Notifications", a: <>Assignments, approval requests and decisions, comments and meeting notes on your tasks, due-date reminders, status changes on your tasks and releases of your apps land in <Link href="/notifications" className="text-brand-700">Inbox</Link>. Allow notifications when the panel asks (or under Profile) to get them as <b>notifications on this device</b> too — whether the panel is open, in the background or closed. Nothing pops up for the page you are already on (a small note shows instead) or while you present a meeting, and your own actions never notify you. <b>Profile → Notify me about</b> chooses which kinds reach your devices; Inbox always has everything.</> },
    ],
  },
];

export default function GuidePage() {
  return (
    <div className="flex flex-col gap-6 animate-fade-in">
      <PageHeader title="Help & guide" description="How FactoTasks works, in a page." />
      {SECTIONS.map((s) => (
        <Card key={s.title}>
          <CardHeader>
            <CardTitle>{s.title}</CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col divide-y divide-line/70">
            {s.items.map((it) => (
              <div key={it.q} className="py-3 first:pt-0 last:pb-0">
                <h3 className="text-sm font-semibold text-ink">{it.q}</h3>
                <p className="mt-1 text-sm leading-relaxed text-ink-muted [&_kbd]:rounded [&_kbd]:border [&_kbd]:border-line [&_kbd]:bg-canvas [&_kbd]:px-1 [&_kbd]:py-0.5 [&_kbd]:font-sans [&_kbd]:text-xs">{it.a}</p>
              </div>
            ))}
          </CardBody>
        </Card>
      ))}
      <p className="text-xs text-ink-subtle">
        Keyboard shortcuts are listed under{" "}
        <Link href="/shortcuts" className="font-medium text-brand-700">
          Keyboard shortcuts
        </Link>
        .
      </p>
    </div>
  );
}
