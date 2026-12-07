# FactoTasks Chat — build plan

Private team chat inside FactoTasks: one-to-one messages, groups anyone can create, one group per app,
live delivery, threads, reactions, files, push notifications. Messages are kept for **3 months**.

UI design (desktop page, phone list, phone conversation, new-chat dialog):
https://claude.ai/artifact/ECfKiWd44kbKhc5cXvZC7T

---

## 1. Decisions (fixed)

| Topic | Decision |
|---|---|
| Who can chat | Everyone with everyone (members, admins, meetings-only members). Deactivated users can't send; their chats stay readable. |
| Privacy | A chat is visible ONLY to its members. Admins have no special access to chats they are not in. No admin export, no message text in the activity log. |
| Groups | Anyone can create a group. The creator is its owner; owners/admins add, remove, rename; anyone can leave. |
| App groups | One per app, created automatically. Members = the app's members, kept in sync by the database. Nobody can leave or add by hand (change app membership instead). Archived app → its group is read-only. |
| Retention | Messages, reactions and files older than **90 days** are deleted every night (files removed from storage too). The chat itself stays. |
| Look | FactoTasks' own look (warm off-white, ink black, Instrument Sans) — see the design canvas. |
| Where | Desktop: new **Chat** item in the left menu under Inbox, with an unread count; full page with list / conversation / thread. Phone: Chat in the menu plus a chat icon with a badge in the top bar (the app has no bottom bar today; adding one is optional, see §9). |

## 2. Limits

| Item | Limit |
|---|---|
| Message text | 4,000 characters |
| Files per message | 10 (same types as task attachments; ≤ 24 MB in one request, larger in pieces, up to 500 MB) |
| Group size | 200 members |
| Group name | 80 characters |
| Edit window | 24 hours after sending (deleting: any time, own messages; group owners/admins may delete any message in their group) |
| Reactions | 12 different emoji per message |
| Sending rate | 30 messages / 10 s per person (stops runaway scripts, never a normal person) |
| Typing signal | at most one every 3 s per person per chat |

---

## 3. Architecture

### 3.1 Data (migration `049_chat.sql` + folded into `schema.sql`, both idempotent)

- **`chats`** — `id`, `kind` (`dm` | `group` | `app`), `title` (groups), `app_id` (unique, app groups), `dm_key`
  (unique: the two user ids sorted, DMs), `color`, `created_by`, `created_at`, `last_seq` (bigint, the newest
  message number), `last_message_at`, `archived_at`.
- **`chat_members`** — `chat_id`, `user_id`, `role` (`owner` | `admin` | `member`), `joined_at`, `last_read_seq`,
  `notify` (`all` | `mentions` | `none`), `muted_until`, `pinned_at`, `hidden_at` (a DM removed from the list
  until a new message), PK (`chat_id`, `user_id`); index (`user_id`).
- **`chat_messages`** — `id`, `chat_id`, `seq` (per chat, 1, 2, 3… — gap-free ordering), `sender_id`, `body`,
  `kind` (`text` | `system`: "Riya added Yash", "Group renamed"), `parent_id` (thread root), `reply_count`,
  `last_reply_at`, `mentions` uuid[], `task_numbers` int[], `client_id` (unique per sender: a re-sent message is
  never stored twice), `edited_at`, `deleted_at`, `created_at`; indexes (`chat_id`, `seq`), (`parent_id`, `seq`),
  (`created_at`) for the nightly trim, and a full-text index on `body` (search).
- **`chat_attachments`** — like `task_attachments` (`drive_file_id`, name, mime, size, width, height), with
  `chat_id` and `message_id`.
- **`chat_reactions`** — (`message_id`, `user_id`, `emoji`) PK.
- **`chat_viewing`** — (`user_id`, `chat_id`, `until`): which chat a person has open right now (no push for it).
- RLS on every table with no policies; grants revoked (as today: only the server's service role touches them).

**RPCs (one round trip each, atomic):**
- `chat_send(chat, sender, body, parent, client_id, mentions, tasks, files)` — locks the chat row, `seq = last_seq + 1`,
  inserts the message + attachments, bumps the thread root's `reply_count`, returns the message and the member
  list for fan-out. Same `client_id` again → returns the stored message (idempotent).
- `chat_list(user)` — every chat of the user with the last message, unread count (others' messages after
  `last_read_seq`, capped at 99), mention flag, pinned/muted; sorted pinned first, then newest.
- `chat_mark_read(chat, user, seq)` — only ever moves forward.
- `chat_open_dm(a, b)` — returns the DM, creating it once (unique `dm_key`, safe when both click at the same time).
- Triggers: app created → its group; `app_members` insert/delete → `chat_members` sync + system message; app archived
  → group archived; user deactivated → removed from groups (kept in DMs, read-only).

### 3.2 Live delivery (Supabase Realtime)

- **One private channel per person**: `user:<id>`. The browser joins it with a short-lived token (1 h, renewed at
  50 min) from `GET /api/chat/realtime-token`, signed with the project's JWT secret; a policy on
  `realtime.messages` lets a token read only its own `user:<sub>` topic. Nobody can listen to anyone else.
- **Sending**: the browser POSTs to `/api/chats/[id]/messages`; the server runs `chat_send`, then broadcasts the
  event to every member's channel in ONE batched call (REST broadcast, service role). Events: `message`, `edit`,
  `delete`, `reaction`, `read`, `typing`, `chat` (created/renamed/members changed), `removed`.
- **Online status**: one shared presence channel (`presence:team`) — online / away (tab hidden 5 min) / offline.
- **Never miss a message**: every event carries `chat_id` + `seq`. The browser keeps the last `seq` per chat;
  a jump (`seq` > last + 1), a reconnect or a tab coming back fetches what is missing
  (`GET /messages?after=<seq>`). If the socket is down for 20 s the page polls every 15 s until it is back, and
  shows a small "Reconnecting…" line. The server stays the source of truth; the live channel only speeds it up.
- Why not the app server: it sleeps and runs up to 2 copies, so it can't hold live connections; Realtime can,
  and the free tier (200 connections, 2 M messages / month) covers 50 people several times over.
- New settings: `SUPABASE_JWT_SECRET` (secret, `FACTOTASKS_` prefix), `NEXT_PUBLIC_SUPABASE_URL` and
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` (plain; the anon key opens nothing — grants stay revoked). Realtime "private
  channels only" switched on in the Supabase dashboard.

### 3.3 Server code

- `lib/chat/access.ts` — `chatForUser(u, chatId)` (member or 404, never 403, so a chat's existence isn't leaked),
  role checks.
- `lib/chat/broadcast.ts` — batched fan-out; failures logged to `app_errors`, never fail the send.
- `lib/chat/notify.ts` — push after a send (see 3.4).
- Routes (all in `withErrors`, all membership-checked):
  `GET/POST /api/chats` (list / create group or open DM), `GET/PATCH/DELETE /api/chats/[id]` (details, rename,
  leave), `POST/DELETE /api/chats/[id]/members`, `GET/POST /api/chats/[id]/messages` (keyset by `seq`, 50 a page;
  `before` / `after` / `around` for jump-to), `PATCH/DELETE /api/chats/[id]/messages/[mid]`,
  `POST /api/chats/[id]/messages/[mid]/reactions`, `POST /api/chats/[id]/read`, `POST /api/chats/[id]/typing`,
  `POST /api/chats/[id]/viewing`, `/api/chats/[id]/attachments` (+ `upload` for large files, same pipeline as
  tasks), `GET /api/chats/search?q=`, `GET /api/chat/realtime-token`.

### 3.4 Notifications

- Push (existing `pushToUsers`) to members who: are not the sender, haven't muted the chat (or are @mentioned),
  `notify` allows it, and are not viewing that chat right now (`chat_viewing`, renewed every 30 s while the chat
  is open, visible and focused). The service worker also skips a push for the chat that is open in front — it
  already does this for any open target page.
- One notification per chat (`tag` = chat id): new messages replace it ("Yash: … · 3 new"), never a pile.
- Title "Yash Parmar" or "InOut · Yash", body = first 120 characters, file → "Sent a file". Tap opens the chat at
  that message.
- Chat messages do NOT go to the Inbox page (it stays for task events); the Chat menu item has its own count.
- Unread total: menu badge, the tab title "(7) FactoTasks", and the installed app's icon badge
  (`navigator.setAppBadge`).

### 3.5 Browser code

- `lib/chat/store.ts` — one store per tab: chat list, loaded pages per chat, pending sends; updated by live events
  and fetches; de-duplicated by `id` and `client_id`; always ordered by `seq`.
- `lib/chat/realtime.ts` — socket, token renewal, reconnect with back-off, gap fetch, poll fallback.
- Components: `chat/chat-page`, `chat-list`, `conversation`, `message` (memoised), `composer`, `thread-panel`,
  `new-chat-dialog`, `chat-details` (members, files, mute, leave), `mention-popover`, `task-chip`.
- Route `/chat` and `/chat/[id]` (phone: list and conversation are separate screens; desktop: one page).

---

## 4. Phase 1 — Core chat (usable on its own)

**Features**
1. Chat page in the menu with unread count; list sections Pinned, App groups, Groups, People; filters
   All / Unread / People / Groups / Apps; search by name.
2. New chat dialog: message a person (opens the existing DM if there is one) or new group (name + people).
3. App groups created for every existing app on migration, members synced from app membership.
4. Conversation: day dividers, sender name + time, consecutive messages from one person grouped, own messages on
   the right, links clickable, line breaks kept, "New messages" divider at the first unread, "Jump to latest"
   button when scrolled up, older messages load on scroll up without the page jumping.
5. Composer: Enter sends, Shift+Enter new line, draft kept per chat (survives reload), 4,000-character counter
   near the limit, paste or drag-drop files and images, upload progress per file, cancel an upload.
6. Sending feels instant: the message shows at once (faded "Sending…"), turns solid when stored, shows "Couldn't
   send — Retry" on failure (retry re-uses the same `client_id`, never a duplicate). Sends keep their order even
   on a slow connection (queued one after another per chat).
7. Live: messages from others appear instantly in the open chat and move the chat to the top of the list.
8. Read state: opening a chat (visible + focused) marks it read up to the newest message on screen; other
   tabs/devices clear their badge at once (`read` event).
9. Push notifications as in 3.4; mute a chat (1 h, 8 h, 1 week, always); notify all / mentions only / nothing.
10. Group management: rename, add/remove people (owner/admin), make admin, leave; system messages for each.
    Last owner leaving → the longest member becomes owner. A DM can be hidden from the list.
11. Files: images show as thumbnails (open in the existing viewer with prev/next), videos play, documents use the
    existing previews; download.
12. Phone layout: list screen ↔ conversation screen, back button, composer stays above the keyboard
    (`visualViewport`), 44 px touch targets, safe-area padding.
13. Nightly trim (in `/api/cron/daily`): messages, reactions and files older than 90 days, in batches of 500,
    storage files deleted after their rows.

**Edge cases handled**
- Two people start the same DM at once → one chat (`dm_key` unique).
- Removed from a group while it is open → the page shows "You're no longer in this group" and the chat leaves the
  list (`removed` event); sends from that moment are refused.
- Deactivated person → shown as "Deactivated", composer replaced by a note.
- App renamed → app group title follows (title read from the app, not copied).
- Slow or offline network → sends wait and go out in order when back; nothing is lost on reload (pending sends
  kept in localStorage with their `client_id`).
- A 401 mid-chat behaves like the rest of the app (sign-in again, drafts and pending sends kept).
- Very long words / links wrap; RTL / Gujarati text renders with the system font fallback.

**Tests**: unit (store ordering, de-dupe, gap detection, mention parsing), schema tests in PGlite (`chat_send`
seq + idempotency, `chat_list` counts, DM race, app-member sync triggers, trim), API e2e (membership refusals for
every route).

**Done when**: two people on two devices chat with no visible delay, unread counts are exact across tabs,
nobody outside a chat can read it through any route, and pulling the network mid-send never loses or doubles a
message.

## 5. Phase 2 — Gmail-level

1. **Threads**: "Reply in thread" opens the right panel (full screen on phones); the root shows "4 replies · last
   10:44" with the repliers' avatars; thread replies notify the root's author and everyone who replied; optional
   "Also send to the chat".
2. **Reactions**: hover / long-press bar with 6 quick emoji + picker; counts with who reacted on hover; toggling
   is instant and live.
3. **Edit** (24 h, shows "edited") and **delete** (shows "Message deleted"; files removed) — live for everyone.
   Up arrow in an empty composer edits your last message.
4. **Typing**: "Riya is typing…", "Riya and Yash are typing…", clears after 6 s or on send.
5. **Online status**: green dot (online), hollow (away), "Last seen 2 h ago" in DMs and member lists.
6. **Seen**: DMs show "Seen" under your last message; groups show "Seen by 6" with the names on hover.
7. **@mentions**: popover of the chat's members while typing `@`, `@all` for groups (owner/admin only in groups
   over 20); mentioned people get a push even if the chat is muted, and the chat shows an `@` in the list.
8. **Pin chats** (top of the list) and **pin messages** in a chat (details panel).
9. **Search**: across all your chats (full-text, Gujarati and English words), results show chat + context; open
   jumps to the message (`around=<seq>`) with it highlighted; search inside one chat from its header.
10. **Chat details panel**: members with roles, shared files and links, mute / notify, leave.
11. Keyboard: Ctrl+K quick switcher (people and chats), Esc closes thread/panels, Alt+↑/↓ next unread chat.

**Done when**: threads, reactions, edits and deletes appear on every open device within a second, and search
finds a message by any word in it.

## 6. Phase 3 — FactoTasks extras

1. **Task cards**: `T-126` in a message shows a live card (title, status, due, assignees) — only to people who
   can see that task; others see plain "T-126".
2. **Make a task from a message**: message menu → task form pre-filled (text through Make title & details, files
   copied as attachments, app = the app group's app), and a link back to the message in the task.
3. **Share a task to chat**: from a task's page, "Share in chat" → pick a chat → card posted.
4. **App group extras**: the group header links to the app, shows the next release; release marked released →
   optional system message in its group ("InOut 3.4.1 is live on Android").
5. **Meetings**: "Discuss in chat" on a meeting opens a group with the meeting's people (created once per meeting).
6. **Voice note** (optional): hold to record up to 2 min, sent as an audio file with a player.

## 7. Phase 4 — Hardening and release

1. Load check: 50 people, 10 messages/s burst, 200 open tabs — no lost events, list stays smooth (message rows
   memoised; long chats keep at most ~300 messages in the page, older pages dropped and reloaded on scroll).
2. Accessibility: screen-reader labels, live region for new messages in the open chat, full keyboard use,
   contrast checked in light and dark themes.
3. Dark theme for every chat screen (existing theme tokens).
4. Monitoring: send failures, broadcast failures and reconnect storms logged to `app_errors`; a daily count in
   the cron log.
5. Guide page section "Chat" and keyboard shortcuts page entries.
6. Release: behind a setting (`app_settings.chat_enabled`) — on for admins first, then everyone.

---

## 8. Security checklist

- Every route checks membership; non-members get 404.
- Realtime tokens only open the person's own channel; payloads only go to members' channels.
- Files served through the panel with the same membership check (range support, no public links).
- Message text never in logs, activity, error reports or push payloads beyond the 120-character preview.
- Rate limits on send, typing, reactions, uploads; body size capped.
- Text rendered as text (links detected, never HTML), so a message can't inject markup.
- Retention enforced by the nightly job; nothing older than 90 days survives (backups follow Supabase's own
  schedule).

## 9. Open choices (defaults chosen; say if you want otherwise)

- **Phone bottom bar** (Home, Tasks, Chat, Meetings, Inbox, as in the design): default = add it, since chat is used
  all day on phones. It changes the phone layout of the whole app.
- **Message preview in push notifications**: default = show the first 120 characters.
- **@all in big groups**: default = owners/admins only in groups over 20 people.

## 10. Order of work and what you run

1. Phase 1 (migration `049_chat.sql`, realtime setup, core UI). You: run the migration, add the 3 settings, switch on
   Realtime private channels.
2. Phase 2 (migration `050_chat_threads_search.sql` if needed).
3. Phase 3.
4. Phase 4 and release to everyone.

Each phase ships only after `npm run verify`, `npx vitest run` and `npm run test-schema` pass, and a two-device
test of the phase's "Done when".
