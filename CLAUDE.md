# CLAUDE.md — FactoTasks

Task tracker for the Version Systems Pvt Ltd **mobile app team** (~50 people): per-app and general
tasks, member status changes with admin approval, office working-time tracking, per-platform
release log (Android/iOS), attachments, and weekly-meeting MOM with a full-screen presentation deck.

> See `AGENTS.md`: this is Next.js 16 with breaking changes — read `node_modules/next/dist/docs/`
> before writing Next-specific code. `PLAN.md` has architecture/permissions; `DEPLOY.md` the deploy steps.

## Tech stack
- **Next.js 16** (App Router, `src/proxy.ts` instead of middleware), React 19, TypeScript 6, Tailwind CSS 4
  (no UI library; hand-rolled `components/ui/*`; dark theme in `src/app/theme-dark.css`)
- **Supabase Postgres** via `@supabase/supabase-js` (service role, server-only); aggregation in SQL RPCs
- **Google Shared Drive** (service account) for task/meeting attachments and meeting recordings (`lib/google-drive.ts`)
- `web-push` (VAPID push notifications), `jose` (JWT), `pdfjs-dist` (document previews; runtime copied to `public/pdfjs`),
  `fflate` (office-file previews/zip), `@electric-sql/pglite` (dev: schema tests)
- Node `>=22` (`engines`)

## Directory structure
```
src/app/                 screens: (dashboard), tasks, tasks/[id], apps, apps/[id], releases, releases/history, approvals,
                         meetings, meetings/[id], meetings/[id]/present (deck), meetings/[id]/print, meetings/series,
                         recordings, analytics, reports, team, notifications, activity, settings, profile, guide, login
src/app/api/             route handlers: tasks/*, apps/*, releases/*, meetings/*, meeting-series/*, recordings/* (chunked
                         upload/finalize/stream), notifications, push, auth/* (incl. sessions), cron/daily, cron/store-check, icon
src/components/          app-shell, task-form/composer/list, attachment-viewer, recordings, meeting-*, release-ui, ui/
src/lib/                 auth, guard, task-access, series-access, validate, domain (vocab + LIMITS), work-time, client-cache,
                         store-check + store-listing (Play/App Store), google-drive, serve-file, recorder/, push, notify
src/proxy.ts             CSP nonce, security headers, auth redirect (cookie `ft_session`)
supabase/schema.sql      full schema, RPCs, triggers, lockdown (re-runnable)
supabase/migrations/     numbered incremental migrations 001-073 (057 unused)
supabase/storage.sql     legacy attachments bucket; maintenance/wipe_to_clean.sql resets test data
scripts/                 test-schema (PGlite), check-setup, create-admin, e2e-api, make-icons, copy-pdfjs, gen-dark-theme
```

## Commands
```bash
npm install
npm run dev                  # http://localhost:3000
npm run build / start
npm run lint                 # eslint .
npm run typecheck            # tsc -p tsconfig.typecheck.json
npm run verify               # typecheck + lint + build — run before every deploy
npm run test                 # vitest unit tests (tests/), also run by .github/workflows/ci.yml
npm run test-schema          # loads schema.sql into PGlite, exercises RPCs + approval workflow (no Supabase)
npm run check                # verifies live Supabase setup (.env.local)
npm run e2e -- <admin-email> <password> [--cleanup]   # API flows against running dev server + live DB
npm run create-admin -- you@company.com "password" First Last
npm run favicon              # regenerate brand PNGs
npm run clean
```
Deploy = `git push` to `main` (App Hosting automatic rollouts).

## Deployment & infra
- **Firebase App Hosting**, project **`pf-balance-vspl`** (shared with FactoReviews, ledger, pf-auto-notification),
  backend **`factotasks`**, region **asia-southeast1**. URL: https://factotasks--pf-balance-vspl.asia-southeast1.hosted.app
- `apphosting.yaml`: cpu 1, 1024 MiB, minInstances 0, maxInstances 2, concurrency 80.
- Git remote: `https://github.com/qa-statusq/factotasks.git` (branch `main`).
- **Cron (cron-job.org, not Cloud Scheduler)**, GET with `Authorization: Bearer <CRON_SECRET>`, TZ Asia/Kolkata:
  - `/api/cron/daily` — daily 09:00: due-date reminders, close overdue meetings, create scheduled meetings, trim logs/inbox/sessions
  - `/api/cron/store-check` — every 30 min: marks versions released when live on Google Play / App Store (`?dry=1` = test)
- Secrets in Secret Manager are prefixed `FACTOTASKS_` (shared project); grant access for both App Hosting
  service accounts with `firebase apphosting:secrets:grantaccess ... --backend factotasks --project pf-balance-vspl`.

## Environment variables (names only)
- Plain (apphosting.yaml): `NODE_ENV`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` (chat realtime), `NEXT_PUBLIC_VAPID_PUBLIC_KEY` (BUILD+RUNTIME), `GOOGLE_DRIVE_ID`, `VAPID_SUBJECT`
- Secrets: `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET` (signs the chat realtime pass), `AUTH_SECRET`, `CRON_SECRET`, `VAPID_PRIVATE_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `PLAY_SERVICE_ACCOUNT_JSON` (optional: Play reviews + vitals), `GEMINI_API_KEY` (free AI Studio key(s), comma-separated, ideally from different Google projects — rotated when one is used up; action items + MOM; optional `GEMINI_MODEL`, `GEMINI_FALLBACK_MODELS`)
  (stored as `FACTOTASKS_<NAME>`)
- Release emails (optional): `SMTP_USER` (plain; an existing Gmail/Workspace account, also the sender) + secret `SMTP_PASS` (its App
  Password); unset = off. Optional `SMTP_HOST` (default smtp.gmail.com:465), `PUBLIC_URL` (logo link; defaults to the App Hosting URL)
- Local only: `APP_PASSWORD` (first-sign-in admin bootstrap), `ADMIN_EMAIL`, `ADMIN_PASSWORD`; optional `XFF_TRUSTED_PROXIES` (IPs/CIDRs skipped in X-Forwarded-For) and `XFF_TRUSTED_HOPS`
- `.env.local` is gitignored; template is `.env.example`. Never commit or echo secret values.

## Architecture & data model
- Tables: `users`, `user_sessions`, `auth_throttle`, `apps`, `app_members`, `releases`, `tasks`, `task_assignees`,
  `task_targets` (task<->release), `task_general_apps`, `task_status_log`, `task_comments`, `task_attachments`,
  `meetings`, `meeting_series`, `meeting_series_members`, `meeting_tasks`, `meeting_notes`, `meeting_attachments`,
  `meeting_recordings`, `recording_shares`, `meeting_members` (038), `notifications`, `push_subscriptions`, `activity_log`, `app_settings`,
  `app_errors` (043: server + browser error log, trimmed after 30 days), chat (049): `chats`, `chat_members`, `chat_messages`,
  `chat_attachments`, `chat_reactions`, `chat_viewing`; `task_nudges` (056), `chat_quick_replies` (059).
- Every screen = one aggregate RPC (`dashboard_pack`, `apps_overview`, `team_overview`, `meeting_pack`, `report_pack`);
  lists use keyset pagination. Client SWR cache + sessionStorage snapshot + 45 s change-counter poll (live updates).
- Status changes are atomic in `task_apply_status`; members' changes park in `requested_status` until admin
  approves/rejects; policy `app_settings.approval_policy` = `done_only` (default) | `all` | `none`.
- Durations are **office working time** (`work_seconds()`: Mon-Fri 09:00-13:00 + 13:45-18:45 IST; 1d = 9h).
- MOM carry-forward count is computed, never stored.
- Roles `admin` | `member`; members see only what visibility rules allow (migrations 007/008/027/028 tightened this).
- Meeting access (`lib/series-access.ts`): admins; members of the meeting's series; for a ONE-TIME meeting
  (`series_id` null) its `meeting_members`. Member lists come from `member_meetings` / `member_recordings` (040).
  App scope "no apps" = sentinel `NO_APPS_ID` in `app_ids` (`lib/meeting-agenda.ts`); empty `app_ids` = every app.
- `users.meetings_only` (037): member sees only Meetings/Recordings/Inbox; server blocks dashboard/team/releases/analytics.
- After a meeting (041): tasks carry `origin_meeting_id` ("Add to meeting"); the meeting page lists them, an admin
  marks the list done (`meetings.tasks_checked_at`), then makes the MOM (`lib/mom.ts`, saved in `meetings.mom`:
  draft → final; members see only a final MOM). Sections come from task state, Gemini only words each line (cached per task).
  Always app by app (General last); only the meeting's list unless "other open tasks" (include_open, carried ones too) is on; format per series (048 `mom_template`), for a ONE-TIME meeting picked on its page and kept in `mom.template` (no migration; remembered once made): timeline | points
  ("Topic: text", no dates). Signed by the viewer (their name, title, email) when shown, copied or opened in Gmail.
- Recording action items (041, `lib/transcript/*`, table `recording_transcripts`): NOT a transcript — only tasks/decisions as
  short English points. Opus pulled from the WebM by byte range (seek index) → Ogg → Gemini, 4-min pieces (+12 s overlap), four at a time. Each answer first writes down what was said (`heard`, never saved: without it, and with 18-min pieces, small remarks were skipped), then topics, then points. The last request only names which points are the SAME (numbers); `mergeSame` joins them, so nothing gets lost. "Lite" models never listen (`noLite`; they invent points) until the full ones stayed busy for 10 tries. Free tier = 20 requests a day per model AND key, and crowded at times: a failed try asks fewer parts at once (`partsAtOnce`) and waits longer (`busyWaitSec`).
  Driven in the background by `components/transcript-runner` (any open tab, one per browser) and by the store-check cron
  (`advanceIdle`) when no tab is open. `lib/gemini.ts`: minimal thinking; a busy/slow model hands over to the next at once; 429 rotates keys.
- Voice tasks (`components/meeting-voice-tasks`, `lib/task-drafts.ts`, `/api/meetings/[id]/task-drafts`): admins and MOM editors
  speak (up to 10 min, WebM rewrapped to Ogg) or paste notes -> Gemini drafts (title, description, heard, owners — every person named, e.g. "… - Sanket, Kashish" at a line end; app only from the
  lists, due as a date) -> review list (people, app, due per task; kept in localStorage) -> created one by one via POST /api/tasks
  (a created row locks, so a retry never duplicates). Each draft: General task (app only as topic -> general_app_ids) or App task
  (targets on the chosen platforms, release-tracked), and a type — both suggested by the AI. "Fix wording" in the task form
  (`/api/tasks/polish`, everyone) only offers (title, description, type); a hedged request (2nd model after 3.5 s) keeps it ~1-2 s.
- Chat (049, `CHAT-PLAN.md`, `lib/chat/*`, `/chat`, `/api/chats/*`): private one-to-one chats, groups (anyone creates; owner/admin
  manage) and one group per app kept in step with `app_members` by trigger. Kept 3 months (`chat_trim` in the daily cron, files too).
  Every message has a per-chat `seq` (gaps -> fetch what is missing) and a `client_id` (a retried send is stored once). Live updates:
  Supabase Realtime private channel `user:<id>` per person; the browser joins with a 1 h JWT signed with `SUPABASE_JWT_SECRET`
  (`/api/chat/realtime-token`), the server broadcasts over REST after each write; a 20 s poll covers a dropped socket.
  Push per message (120-char preview) except to people viewing that chat (`chat_viewing`, 45 s heartbeat), muted or mentions-only.
  Phones get a bottom bar (`--bottom-bar-h` on `<html>`, class `has-bottom-bar`); an open conversation hides it and the top bar.
- Chat phase 2 (050): threads (`parent_id`; thread-only replies don't move the chat's read mark, "Also send to the chat" =
  `also_in_chat`; replies notify the root's author + repliers, push opens `/chat/<id>?thread=<root>`), reactions (toggle, 20 max; adding one pushes the message's author — `notifyReaction`, tag `react:<msg>`, opens `?m=<seq>`; mentions-only still hears it, off / muted / viewing don't),
  edit (own, 24 h) / delete (files removed), pinned messages (50), Seen / Seen by N from members' `last_read_seq` (`read` event
  goes to everyone), typing (`typing` broadcast, 3 s throttle), online/away via Realtime presence channel `presence:team` +
  `users.last_seen_at` heartbeat, search (`chat_search`, ILIKE per word; `?m=<seq>` jumps via `chat_messages_around`),
  details tabs Pinned / Files / Links, Ctrl+K switcher, Alt+Up/Down next unread, Esc closes the thread.
- Chat speed: a send is ONE database trip when warm — `chatContext()` (lib/chat/server.ts) caches a chat's settings + members
  15 s per instance (`forgetChat` on member/title changes; writes only — RPCs re-check membership, reads stay uncached) and the
  send/typing/reaction limits are in memory (`rateLimitedLocal`). 051 `chat_send_live` broadcasts from inside the database
  (`realtime.send`, returns `live`); the route falls back to chat_send + REST broadcast if 051 is missing (rechecked every 60 s).
  After the live channel was down, the open chat's newest 50 messages are fetched again (missed edits/reactions).
- Chat phase 3 (052): T-numbers in a message show live task cards (`/api/chat/task-cards`, only tasks the viewer may see;
  batched + 60 s cache in `components/chat/task-cards`); "Make a task" in the message menu (task form titled with the message,
  app group's app; after creation the files are COPIED onto the task by `/api/tasks/[id]/attachments/from-chat` (Drive copy)
  and a comment links back to `/chat/<id>?m=<seq>`); "Share in chat" on a task page posts "note
T-n"; app groups show the next
  version per platform under the header and get "🚀 App 1.2 is live on Android" (`announceInAppChat` from `applyReleased`);
  "Discuss in chat" on a meeting = ONE group per meeting SERIES (055 `chats.series_id`, `chat_series_group`, titled with
  the series name, its people; the first call adopts the newest date-wise 052 group) and one per ONE-TIME meeting (`chats.meeting_id`,
  `chat_meeting_group`); caller owns a new group, later callers join; without 055 the route falls back to per-meeting; voice notes (mic in the composer, up to 2 min, `.weba`/`.m4a`/`.ogg` stored as audio/*).
  Chat details: my settings (notify / mute / pin) apply at once via `updateChatSettings` (saved one at a time per chat, last
  choice wins, rolled back on failure); Pinned / Files / Links load together and stay cached per chat.
- Chat phase 4: message rows are `memo`ised (stable `actions`, `useMemberMap` ignores read-mark changes); a chat keeps
  ~300 messages on the page (`trimThread` at the bottom, older ones load again on scroll). Screen readers hear only new
  messages from others (sr-only live line; the log itself is `aria-live=off`). Monitoring to `app_errors`: browser send
  failures (5xx), reconnect storms (5 drops / 5 min), database live-delivery failures; the daily cron logs the 24 h chat count.
  `app_settings.chat_access` = all (default) | admins | off (Settings → Chat): every chat route answers 403 via `chatGate`,
  /me carries `chat`, the menu / bottom bar / Share / Discuss hide. Guide + shortcuts have a Chat section; `g c` opens Chat.
- Read receipts (053 `chat_members.last_read_at`, set by `chat_mark_read` when the mark moves; the details route falls back
  without it): ticks on my messages (one grey = saved, two grey = reached them — online/away or seen since, two blue = read; in
  groups everyone), time + ticks under the LAST message of my run, "Seen 5 min ago" (DM) / "Seen by A, B +2 · when" (groups,
  opens who saw it, when, and who hasn't). Last seen: header + member list ("Away, Last seen …"), set locally when presence drops.
  Edit / delete / pin are optimistic (rolled back on refusal); the hover toolbar sits on the message's own side.
- Receipts + replies (054): `chat_members.last_delivered_seq` (browser batches POST /api/chat/delivered on arrival / list load ->
  `chat_mark_delivered`, "delivered" event to the senders), `chat_receipts` (per person delivered/read time, trimmed with chat) ->
  "Info" on my message (`/api/chats/[id]/messages/[msgId]/info`, WhatsApp-style). Ticks only in DMs (no Seen line); groups keep
  "Seen by". Quote replies: `chat_messages.reply_to` (Reply in hover toolbar / menu, swipe right on phones; tap a quote to jump).
  Without 054 everything falls back quietly (presence-guess ticks, quote dropped). A jump (`thread.focus` / `?m=`) is one-shot:
  `consumeFocus` after the flash and the page drops `?m=`.
- Quick chat (desktop, every page but /chat, /present, /print; `components/chat/quick-chat.tsx`, state in `lib/chat/dock.ts`,
  localStorage `ft_quick_chat` = {panel, wins:[{id,min,used}]}): a quiet bar bottom-right -> list with one segmented filter
  (All/Unread/People/Groups/Apps; open chats are NOT highlighted) -> up to 3 chats side by side (340 px windows; a 4th closes the
  least recently used; narrow screens fold the older ones to title bars); open/close animate (`dock-in`/`dock-out`); Alt+Q.
  Each open window holds the chat "viewing" via `holdOpenChat` (client.ts; `state.open` is a list). The dock publishes its
  height as `--dock-h` so the scroll-to-top button sits above it. Ctrl/⌘+K is global (`ChatSearchHost` in the app shell):
  scopes on the left (Everything/People/Groups/Apps/Messages/Files with counts, Tab cycles), results, preview on the right;
  files = `/api/chats/search?files=1`; Enter opens in the dock on desktop pages, Ctrl+Enter / on /chat the full page.
- Dark theme: NEVER write `dark:text-*-50/100/200` (or dark borders 700-900) — the theme already turns 50-200 into dark tints and 700-900 text light, so such overrides become dark-on-dark. Use the light-mode class alone.
- Dark theme (`scripts/gen-dark-theme.mjs` -> `theme-dark.css`) uses Zoho-like neutral greys: page #202124, cards #26272a,
  lines #383b3f, text #dcdcdc / #b4b4b4 / #919296.
- My day (056, `lib/my-day.ts`): the daily cron (weekdays) sends each person one push + Inbox row (kind `my.day`): due today,
  overdue, approvals waiting, today's meetings, unread @mentions; admins also a team line. Pref `notify.my_day` (Profile; off also
  skips the Inbox row). Quiet tasks (`lib/stale-nudge.ts`, table `task_nudges`, `app_settings.stale_nudge_days` = 3, Settings → Tasks): "In progress"
  with no change/comment for N working days -> assignees get `task.stale` with Still on it / Blocked / Done in the Inbox (Blocked and
  Done go through the normal status route, so approvals apply); once per task per N days.
- Recording action items carry title, description, type, scope (old ones fall back to text). When every ready recording's transcript
  is done, admins + MOM editors get "Tasks from action items" (`/api/meetings/[id]/action-drafts`, no AI) -> the voice-tasks
  review list in "actions" mode (own localStorage keys `ft-action-tasks:*`; made/removed items never offered again).
- MOM decisions (`mom.decisions`, switch "Decisions from the recording" next to the action-items one; "Make MOM from action items" asks Action items only / Action items and decisions): the recording's `kind: decision` points become a "Decisions:" section (key `decisions`) of each group. Both switches, either, or decisions alone all work; the meeting page lists decisions under the action items (`given.decisions`).
- MOM wording from a recording, BOTH formats (`lib/mom-minutes.ts`): action items + decisions are written by ONE AI call as minutes: a 1-4 word label + one or two short sentences, grouped by product so app and web never mix
  (a listed app, or another one the meeting names, e.g. "factoHR Web", "Common for A and B"; a group of one entry goes to General; the recording's own app wins). Points format: "Decisions:" then "Action items:" (no headings without decisions);
  timeline: action items in the date sections (no labels), decisions last. `subs` only on older drafts; an entry joining more than 4 points is refused; owners / due days only as heard, the time index as context;
  with decisions on also subjects only discussed with a concrete result. Every noted point must be covered (`from`), left-out ones come back as noted; cached in `mom.minutes` by input hash.
  Never "The team will …" (`NO_TEAM` in the prompts + `withoutTeam` on the answer; task points name their assignees). Mail: "Dear Team,", apps numbered, "Best Regards,".
- MOM + action items (`MomActions` in lib/mom.ts, saved as `mom.actions`): none (tasks only) | extra (tasks + action items
  nobody added — `likelyTask` in lib/action-match.ts, the same "Looks added" check the meeting page shows) | only (just the action
  items: "Make MOM from action items" inside the action-items card, before the list is checked). Item lines use ids `ai-<hash>`,
  number 0, app = the item's app (else General), section from the spoken due date.
- Recording time index ("What was discussed when"): the SAME listening that finds action items writes `topics` per part
  ({at, topic, said, who}, at = seconds from the recording's start) into `recording_transcripts.pieces[].topics` and, once complete, the whole list into the `topics` column (061; null = not
  indexed yet, [] = nothing found; the code falls back to the parts without 061) — no extra audio. Older recordings: `indexOldTopics` (store-check cron, only when no action items are moving) listens once more for
  topics only and never touches their action items; a part failing 3 times is given up (`tt` tries); any 429 stops the run; it
  only starts with > 120 s of the cron's budget left (advanceIdle steps get only the time left, so the digest always runs). Player: topic list under the video, typing filters locally (no AI), Enter asks
  the AI about that recording (`/api/ask` with `recording_id`). Ask target "discussions" (`runDiscussions`): recordings the asker
  may open, ranked with `rankByTopic`; results play IN PLACE over the current page (`openMoment` -> `MomentPlayerHost` in the shell, components/moment-player.tsx; Ask, Ctrl+K and the Decisions log; closing returns to the same spot, an open Ask stays open). `/recordings?play=<id>&t=<sec>` still works for direct links. Ask closed by an outside click only strips its history marker (never history.back(), which could undo the link being clicked). Ask understands Gujarati / Hindi (script or
  English letters; `looksLikeQuestion` knows su / kyare / kidhu …) and gets the team's frequent task-title words (`teamVocab`).
- 060: `notifications.url` (Inbox rows open the push's link, e.g. My day); taking someone off a series removes them from its
  chat group (admins stay; deleting the series keeps the group). A task made from a chat message writes its number into that
  message's `task_numbers` (from-chat route, creator only) so "Create task?" disappears for everyone. Long reads page past
  PostgREST's 1000-row cap with `selectPaged` (lib/supabase.ts).
- Release emails (062, `lib/release-mail.ts`, `lib/mail.ts`): when a version is marked released (`applyReleased`, so manual and
  store check alike) the app's list (`apps.release_mail_to`, switch `release_mail_on`, Settings tab of the app) gets ONE plain
  email in layout "D · Compact digest" (logo row over a dark rule, "<App> <ver>" + green "is live on <store>", time, four number boxes — 2 × 2 on phones via a media query, one task list with Feature/Fix/Improvement tags, green store button (readable in dark-mode mail apps; font set on every element) whose arrow is `public/brand/mail-arrow.png` from `scripts/make-mail-arrow.mjs` since mail apps drop SVG; no animation; "What's new" carries a grey tag "AI summary" or "Reviewed by <name>" from 063 `releases.store_notes_ai`; "Mark these done in Zoho" table when shipped tasks carry Zoho IDs) to the whole list in the To line (no Bcc; exactly the app's list — the sending account gets it only if it is on that list) from `SMTP_USER` over SMTP (nodemailer, Gmail App Password; ~500/day on Gmail, ~2,000 on Workspace):
  exact time (marked_released_at, IST; back-dated releases name both days), What's new (store notes), every shipped task grouped
  Features / Fixes / Improvements / Other work, previous version, working days, team, store button. Internal only, no panel links.
  Once per version: every sender takes `mail_claim` in the DB first (automatic: only when unclaimed, unsent, tries < 3; a claim never released = outcome unknown, never taken over automatically); a dropped line after the message went over = "may have arrived" (`MailError.maybeSent`), never retried; Send again (admin) refused within 10 min of a send and warns when a send was cut off; surely-unsent failures retried by the store-check cron (3 tries, 24 h); release sheet shows
  the status + Send again (admins); "Send a test email to me" on the app's card.
- Zoho task IDs (063 `tasks.zoho_ids` text[], ≤10, GIN; `lib/zoho.ts`): optional field "Zoho task ID (optional)" in the task form
  (typed key FH-T245 or a pasted Zoho link → the ID), chip on the task page, list search / Ask find a task by its key, voice / paste-notes
  drafts carry them (AI field + any "Zoho FH-T245" in what was heard), chat "Make a task" prefills keys written in the message. A new task
  without IDs never sends the column (works before 063).
- Chat fixes (064): read marks only move forward (row lock), reactions / pins refused in read-only chats, `chat_trim` keeps a
  thread whose replies are recent (one batch pick for files and deletes), `reply_to` indexed, one `chat_attachments` row per
  stored file (unique `drive_file_id`, created only when no duplicates remain; the upload finish returns the existing row).
- Storage cleanup (065, `lib/storage-cleanup.ts`, Settings → Storage, `/api/storage`): OFF until an admin turns it on
  (`app_settings.storage_cleanup` = {enabled, video_months 3|6|12|24|0, file_months 6|12|24|0, large_mb 25|50|100|200}). Runs from the
  store-check cron once a night 01:00-07:00 IST (`storage_claim` per day). Recording VIDEOS older than N months (not `keep`) lose the file
  only (row, action items, topics stay; `drive_file_id` null + `video_removed_at`; stream 410); task files >= M MB on tasks closed
  (status_since) > N months are deleted with a `task_removed_files` line. Both only after a notice >= 7 days old (`cleanup_warned_at`;
  for files given during the current closed spell; rule changes withdraw notices). Notice kind `storage.cleanup` (recorder + admins).
  Failed recordings after 7 days; monthly sweep of Drive files no row knows (panel-written, 7+ days, panel folders / root audio-video;
  any failed read aborts, >30% unused = safety stop). Every claim is compare-and-set; every removal is in Activity. Keep = pin on the
  recording (admins). Always on: quiet-task markers of closed tasks, login counters after 7 days.
- Group posts from the panel (`announceInAppChat` with `push`): the weekly digest is a title, summary, then sections with one
  "• T-n title" per line (`composeDigest`); the chat renders such list posts as a card (`PanelPost`, no task cards). Digest and
  "is live" posts push to the group (`pushPanelPost`: chat mute / mentions-only / viewing respected); release notices and the
  "is live" push share tag `release:<id>` so a device shows one. 066: posts go in through `chat_post` (`chat_messages.post`)
  and count as unread in the group like a person's message; membership lines ("X added Y", renames) stay quiet.
- Recorder: sound always goes through one AudioContext mixer (even one source), so the recorded track never ends; a microphone unplugged
  and plugged back in (or a switched input) is re-opened and swapped in (`capture.swapMic`, `watchMic` in use-recorder: devicechange +
  2 s poll; the mic the recording started with is preferred when it comes back) without stopping the recording.
- Recording never stops by itself (`lib/use-recorder.ts`, `lib/recorder/*`): only Stop ends it. `FileUpload` (one file's upload, tested alone) never gives up on a passing failure and re-sends the whole file
  if its row is gone; `LocalCopy` (IndexedDB `ft-recorder`, per person, 7 days) is sent on the next open after the page closed or was killed (`leftBehind`); the screen share ending keeps the microphone
  recording and offers "Share screen again" (= the next part, a new file); a failed browser recorder restarts as a new part (3 per minute); `keepAwake` holds the Screen Wake Lock (a LOCKED phone still loses the
  microphone: no web page can prevent it). Causes go to `app_errors` (scope recorder). `expireStaleUploads` asks the storage before removing a row, never goes by `size_bytes`.
- Store release notes (058 `releases.store_notes`, `lib/release-notes.ts`, `/api/releases/[id]/store-notes`): Gemini writes user-facing
  bullets from the version's done tasks (internal types qa/release/research/marketing never; nothing user-facing = "Bug fixes and performance improvements"; fallback: titles; Android 500 chars), written AUTOMATICALLY on release when none exist (`ensureStoreNotes`, before the chat post and the email; never over hand-written notes); edit / copy in the release sheet; added under the
  "is live" chat announcement. Weekly app digest (`lib/app-digest.ts`): Friday after 17:30 IST from the store-check cron, once per
  week (`app_digest_claim`), one post per active app group (posted WITHOUT a push each; then ONE push per person for all their apps — `pushDigests` / `digestPushFor`, grouped by app set, tag `digest:<week>`; one app opens its group, several open /chat) (`chat_system_tasks` keeps T-number cards; `?dry=1&digest=1` previews).
  Long panel posts render as a card (line breaks + task cards).
- Chat: "Create task?" chip under messages that read like an assignment (`lib/chat/task-suggest.ts`, client-side rules; click ->
  `/api/chat/suggest-task` Gemini prefill -> the "Make a task" form). Quick replies (059, `/api/chat/quick-replies`, defaults when
  none saved, localStorage fallback): button in the composer or "/" in an empty box.
- Ask the panel (Ctrl+K scope "Ask", `lib/ask.ts` + `lib/ask-run.ts`, `/api/ask`): Gemini turns a question into a structured plan
  (never SQL); the server runs it with members' visibility. A task topic is matched loosely in JS (`rankByTopic`: word forms, typos, the AI's
  `keywords` synonyms; title counts double; nothing at all -> `rankNear`: a near word sharing a long beginning, "freshchat" -> Freshdesk, named in the answer), best match + its done date in the answer; no hits with filters -> searched again without them (`memberTaskFilter` copies the rule in `/api/tasks` — keep them in step).
- Text areas (`ui/field.tsx` Textarea) grow with their text (rows = minimum, max ~half the screen); `fitTextarea` for raw ones.
- `experimental.proxyClientMaxBodySize` = 26mb: the proxy cuts request bodies at 10 MB by default (broke 10-24 MB attachments).
- MOM writes are compare-and-set on `mom.updated_at`; "make" claims `mom.making` (stale after 150 s) so two people can't clash.
- Recording starts behind a check dialog (`components/record-check.tsx`): screen preview, mic level, system audio
  verified (browsers can't force the "share system audio" toggle); silence/ended warnings while recording.
- A released version shows in ONE meeting: the one whose window holds `releases.marked_released_at` (042, set by trigger;
  `released_at` is the release day, often back-dated), or while it still carries an open task of that meeting.
- Release requests (067, `lib/release-requests.ts`, `/api/release-requests`): under any approval policy but "none" a MEMBER's new
  version, or change to a version's task list, goes to `release_requests` (nothing created / relinked yet); version name, code,
  dates and notes still save at once. Approvals lists each in full (fields, every task with description + status; edits as
  adds / takes out); approve runs `createRelease` / `setReleaseTasks` as an admin's own save (claimed by deleting the row, put
  back if it fails); send back / withdraw drop it. Without 067 the older path applies (below).
- Task edit requests (068, `lib/task-edits.ts`, `/api/task-edits`): a MEMBER's task edit saves at once (title, description, apps,
  people…); only moving or clearing a due date that is already set goes to `task_edit_requests` (under any approval policy but
  "none"; with "none", or without 068, it is refused). The rest of the same edit still saves. Approvals and the task page show
  Now → Asked for (`components/edit-changes.tsx` ChangeTable); approve replays it as the admin's save (`applyTaskEdit`), row claimed
  by delete and put back on failure. (Before 2026-12-21 every member edit waited; older requests still decide the same way.)
- Team features (069 `job_claim`, `standups`, `store_reviews`, `app_vitals`, `releases.vitals_alerted_at`, `share_links`):
  - The assistant is called **Jugnu** (जुगनू, firefly; `components/jugnu.tsx`: `JUGNU` name + `JugnuAvatar` — gradient badge with a face, blinks, eyes follow the pointer, looks around while thinking, smiles/hops on an answer, pulsing tail light; `.jugnu-*` CSS). Waiting = a checklist of steps worded from the question (tasks / meetings / recordings / chat / releases; random phrasings), a seconds counter after 5 s, shimmer lines; answers write in word by word (`RevealText`, once per turn).
  - Ask (`components/ask-panel.tsx`, `AskPanelHost` in the shell): Jugnu peeking in from the right edge of every page (`EdgeTab`, `.jugnu-dock` in globals.css; hover / focus: he steps
    out, wings open, "Ask Jugnu · Ctrl J" beside him, and after ~0.5 s three of the page's questions drop in — a click asks one; none while a question runs or an answer waits; hidden on /present and /print) or Ctrl+J opens a side panel (400 px, page stays usable; full
    screen on phones): suggestions per page, a running thread (sessionStorage `ft_ask_thread`, 12 turns), answers with task / moment /
    meeting / message rows, mic -> `/api/ask/voice` (English / Gujarati / Hindi). The thread lives outside the panel (module store): a question keeps running when the panel closes (click outside, Esc) and the tab shows a dot when its answer lands. Curved left edge like the task sheet. Gemini look: `.ask-*` classes in globals.css
    (moving blue→purple→rose→amber gradient on the tab, input border, "Hello, <name>"; shimmer + steps while thinking; answers rise in;
    all still under reduced motion). AI busy / slow / out of allowance -> `localPlan` (keyword plan), never an error; the AI call is hedged
    (2nd model after 2.5 s), plans cached 10 min, context 1 min. Ctrl+K is search only: its "Ask" row (a typed question)
    and `openAsk()` hand over to the panel; without chat Ctrl+K opens the panel.
  - Answers (`lib/ask-answer.ts`): the plan has a target (tasks, meetings, messages, discussions, releases, apps, people, help, talk, search) and a
    mode (list | explain). Plain lists / counts keep the computed line; everything else gets a second hedged AI call that writes the answer ONLY
    from facts read with the asker's visibility (tasks + comments, meetings + final MOM, action items, moments, versions, store reviews / vitals,
    people — workload numbers admins only, `lib/ask-help.ts` = how the panel works, keep it in step with the Help page). Nothing in the first place
    -> every other place is searched before saying so. Chat messages are found and shown but never sent to the AI. An answer naming a T-number it
    wasn't shown is dropped; AI busy -> plain answer. The last 3 turns go along for follow-ups (voice: `X-Ask-History` header).
  - Sidebar is 9 items (Work: Dashboard, Tasks, Apps, Releases, Meetings, Chat, Inbox; Team: Team, Approvals, Settings); the rest are
    tabs on the list page (`components/section-tabs.tsx`): Meetings | Recordings | Decisions, People | Standup | Workload | Analytics, Settings | Activity.
  - Standup (`lib/standup.ts`, `/standup`, `/api/standup`; `app_settings.standup_on`, OFF until Settings → Tasks): weekdays the store-check
    cron asks at 10:00 IST (`standup.ask`, `job_claim('standup_ask_day')`), posts one "🌅 Standup" per app group at 11:30 (`standup_post_day`);
    a blocker pushes admins at once (`standup.blocker`). UI `components/standup-card.tsx`: tap-to-pick task chips (8 shown, 12 max,
    "Something else" note), Blocking No/Yes, done chips preselected; a card on the Dashboard on weekdays when on (sent = one line + Edit);
    admins see "Team today" as person cards (blocked first).
  - Decisions log (`/decisions`, `lib/decisions.ts`): every `kind: decision` action item of recordings the viewer may open, matched to the
    time index (`decisionMoment`) so "Play" jumps to the moment.
  - Version compare (`/releases/compare`): two versions of one app + platform, tasks grouped by type, store notes.
  - Workload (`/team/workload`, `lib/workload.ts`, admins): this week's hours per person from open tasks (typical hours per person, 4 h default),
    overloaded / busy / has room, "Move to…" reassigns.
  - Store tab on an app (`components/app-store-tab.tsx`, `/api/apps/[id]/store`, `lib/store-quality.ts`, `lib/google-play.ts`): Play reviews +
    Android vitals (crash / ANR per version code) via `PLAY_SERVICE_ACCOUNT_JSON` (secret `FACTOTASKS_PLAY_SERVICE_ACCOUNT_JSON`: the shared
    Play robot FactoReviews uses, already invited for every app), else the Drive robot; App Store reviews from Apple's public feed (needs the App Store link with its id). AI topic per review. Synced by the
    store-check cron from 08:00 IST (each app every ~20 h; mark `app_settings.store_quality:<app>`), "Sync now" for admins. "By version" = one list per store (table-like grid on wide screens, stacked rows on phones — no sideways scroll; a "Live" tag on the last released version) (Android: rating, crash rate, ANR rate vs Google's 1.09% / 0.47% limits, average DAILY users of the last 3 weeks; iOS: rating only), newest version first by its numbers. Sync reads Play and the App Store in parallel; Sync now gives the AI topics ~40 s and the browser waits 75 s (a timeout = "still syncing", data refetched). A released Android
    version clearly worse than the previous one (>30% and >=0.1 pt) is announced once in the app group + admins (`release.vitals`).
  - Client links (`lib/share-links.ts`, Settings tab card, `/share/<token>` public via the proxy, noindex): admin-made, revocable, only the
    token's hash stored (link shown once); live versions, dates, store notes, next version's progress — nothing internal.
- Same task twice (070 `meeting_tasks.given`, `lib/task-dup.ts` + `task-dup-run.ts`, `/api/tasks/similar`, `components/same-task.tsx`): new tasks (form on
  title blur and on Create, action items, voice / notes drafts, chat "Make a task") are compared by meaning with the open tasks and those done <= 30 days
  that the person may see (5 items per AI call; the AI must copy the matched title or the match is dropped; AI busy -> near-identical titles only). It only
  suggests: "Use T-n" (`/api/tasks/[id]/reuse`: new wording as a comment, optional people, counts as given in the meeting) or "Create anyway"; never blocks,
  never merges. `givenTaskIds` = origin_meeting_id + given; a plain pin stays an agenda item. An action item notes its task in `task_number` (`markItemTask`).
- Action item owners (`lib/transcript/owners.ts`): voices can't be recognised, so an owner is kept only when the quoted words (`owner_said`) name the
  person; the sentence never names who. Items without that quote (made before 2026-12-22) show no owner ("Find again" makes them fresh). Speaker names
  on the time index were the same guess: only "Sir" / "Madam" is shown (`heardSpeaker`). Never put a real name in a prompt example.
- Interaction motion (`components/ui/motion.tsx`, `lib/use-leaving.ts`, CSS at the end of globals.css; one easing `--ease-soft`, no bounce, all still under reduced motion):
  - A write calls `markMoved(id)`; `useLeaving` keeps that row as a ghost until `FoldLi` has folded it (only rows this person moved; a filter change folds nothing). Approvals /
    dashboard approvals: `useVerdicts` + `DecideButtons` show Approved / Sent back first; never use `dropEverywhere` there.
  - Finished via the status pill: tick + toast with Undo (6 s; `toast(msg, type, detail, action)`): withdraws a member's request, or sets the old status again (a normal status change, so people are notified again).
  - `Roll` = rolling numbers; `DashStat` = dashboard cards that link to their list and show the first 4 tasks on hover (same filters as the count in `dashboard_pack` — keep in step).
  - `Glide` = one sliding highlight (sidebar, section tabs, app tabs): first child of a `glide-track relative` box, active item marked `data-glide-on`.
  - Task preview (`lib/task-peek.ts`, `TaskPeekHost`): mouse resting on a task title; comment / due date / open; never on touch or inside dialogs.
  - Text people typed is shown with `LinkedText` / `RichText` / `ClampedText` (`ui/rich-text.tsx`, `lib/linkify.ts`: http(s) and www. links, T-numbers), never as a bare string, except inside a link or button. `taskLinks={false}` in the deck and minutes; `shortLinks` ("Google Doc") in the hover card.
  - Inbox: opening it marks everything read after 1.5 s (the user wants it so; no per-row reading); what was unread keeps its dot for that visit, new rows slide in (`FoldLi entering`).
  - `ReleaseLive` shows once in the release sheet when a version is released from it; `LevelWave` in the recording bar (amber after 10 quiet seconds).
- Recordings and sharing them (`components/recording-dialog.tsx` `RecordingDialog` = the ONE dialog; its steps `ShareStep` / `PublicStep` / `EmailStep` in `components/share-moment.tsx`):
  - watch -> share -> public | email. The video element is the same in every step and never moves; only what is under it changes. `share` = opened at sharing ("whole" from the list's Share; a point
    from Decisions / Ask via `shareMoment()` + `ShareMomentHost`). Each step is its own history entry (`StepChrome`; `use-modal-chrome` handles three deep). Never swap one `Sheet` for another in place.
  - A point = from its time to where the next one starts (`pointEnd` in `lib/clip-rules.ts`, max 5 min), "Change time" to adjust; `usePart` (`components/part-player.tsx`) keeps the video inside it.
  - In chat (everyone, up to 10 chats at once, `TargetGrid`): plain text "note / ▶ title / <origin>/recordings?play=<id>&t=<sec>&to=<sec>" (`lib/chat/moment.ts`); no `t` = the whole recording. `ChatMoment` fills
    the bubble like a sent video; its picture is drawn in the browser once on screen (`lib/recording-shot.ts`). `/api/chat/moment-cards` returns only recordings the viewer may open; others see it locked.
    `flatBody` hides the address in lists, quotes and pushes. `/api/recordings/[id]/viewers?chat=<ids>` = how many of those groups can't open it.
  - Public link (admins, 071 `recording_clips`, `lib/clips.ts`): one point = the browser plays it once and re-records it (`lib/cut-clip.ts`: canvas + MediaRecorder, max 5 min, 24 MB;
    a server cut would only start at a keyframe and leak what came before), the server makes an ordinary MP4 (`lib/plain-mp4.ts`) in the folder "Public clips".
    The whole recording (072 `whole`) = no copy: `/share/clip/<token>/video` streams the recording's own video; such a row NEVER holds a file id (check constraint), so turning it off can't delete the
    recording; it ends when the video is removed. `/share/clip/<token>` is public, noindex, only the token's hash stored. Turned off / ended = 404 at once, a clip's file deleted (store-check cron
    `removeEndedClips`); deleting the recording or meeting deletes its clips; the orphan sweep knows them.
- Task hover card: title and buttons fixed, one scroll in the middle; long text folds (`Fold`, "Read more"), ‹ n of N › steps through comments.
- Members adding a task to an already-released version file an approval request; the target waits unstamped
  (`released_at` null) until approve (ships) or reject/withdraw (unlinked) — `settlePendingShip` in `lib/releases.ts`.
- Every API handler is wrapped in `withErrors` (lib/api.ts): unexpected throws become JSON 500s logged to `app_errors`.
- Installed app (PWA): the SameSite=Strict cookie can be missing on a launch from the home screen / a notification / another app, so the proxy answers such a cookieless navigation (Sec-Fetch-Site not same-origin) with a meta-refresh page that reloads the same URL same-origin (cookie sent; really signed out -> /login, no loop); the login page also checks /api/auth/me and goes on when a session exists. Back closes overlays: dialogs via useModalChrome, the Ask panel via its own history entry (no scroll lock), the chat message action sheet.
- Any 401 signs the tab out (`/login?expired=1`, proxy expires the cookie); 401 only ever means a dead session.
  Sign-ins roll: the proxy re-issues a token older than 12 h (7 days from last use). While a meeting is being recorded
  a dead session never leaves the page (`holdSessionEnd`); chunk uploads wait for a new sign-in in another tab.
- Security rules (audit 2026-12-29; tests `security.test.ts`, `security-account.test.ts`):
  - Sign-ins end 30 days after they were made, but only once unused for 8 h (never mid-use; a tab that never rests ends after day 37 between 2 and 5 at night IST; never during the person's own recording: `signInOver` + `recordingNow`, lib/auth.ts), and after 7 unused days; a token without `sid` is never renewed. New passwords: `lib/password-rules.ts` (10+, not common, not the own name).
  - Resetting someone's password, making or adding an admin needs the acting admin's OWN password (`confirmSelf`, lib/reauth.ts, `confirm_password`; 403 when wrong); own password only via /api/auth/password. Admins hear about it (`security.admin`).
  - A sign-in on a browser without the signed `ft_device` cookie tells the person (`security.device`; can't be switched off). A browser already signed in is marked as known by `nameThisDevice` (PATCH /api/auth/sessions).
  - App Hosting replaces the User-Agent with "Google": the browser's own name is sent by the page (`lib/client-device.ts`, read with `browserOf`), for display only. It also appends Google front-end IPs to
    X-Forwarded-For: `PROXY_SPECS` (lib/throttle.ts) skips them.
  - Proxy: API writes with Sec-Fetch-Site cross-site / same-site get 403; an uploaded HTML file (`?run=1`) runs only in the viewer's iframe, opened on its own it downloads.
  - Any size read from an uploaded file is bounded before looping or buffering (EBML numbers max 8 bytes). Public pages use `publicLimited`.
  - Approvals send `seen` (requested_at): a request replaced meanwhile answers 409. Members can't move a version with tasks to another platform.
  - Live channel (073 `ft_live_person`): the realtime policies accept only active people in `users`; the pass lasts 15 min. Supabase's own sign-up must stay OFF (Authentication → Sign In / Providers).
- Attachments: up to 500 MB; files > 24 MB go browser -> Shared Drive in pieces; served through the panel
  (`lib/serve-file.ts`, range support); magic-byte sniffing, generated keys. UI must never name the storage service.
  (README still describes Supabase Storage / 15 MB — outdated since migration 020.)
- RLS on every table with no policies + revoked PostgREST grants; only the server's service role touches the DB.
- **Schema changes ship twice**: new numbered file in `supabase/migrations/` AND folded into `schema.sql`; both idempotent.

## Recent work (last ~40 commits, 2026-10-27 to 2026-11-23)
- Working-time durations and one date-time format everywhere.
- "Round 2/3" audit passes: DB functions synced with schema.sql, security caps, notifications, phone layouts, dead code.
- Member visibility on meetings/analytics (migrations 027, 028, 031 meeting people), signed-in devices (032).
- Attachments: faster parallel uploads, viewer with prev/next, caching, name-order, up to 500 MB, permanent deletes.
- Store check (Play / App Store) marking versions released; cron moved to cron-job.org.
- Dark mode (Light/Dark/System per user); Next.js 16.4.6 security bump.
- Meetings: recordings play/seek/download at any length, meeting files + notes, weekly meetings auto-created,
  meeting time edit, app-wise general tasks, document previews (PDF / spreadsheets as grids / presentations).
- Latest: new-release dialog never offers cancelled or already-shipped tasks; long-text overflow fixes.
