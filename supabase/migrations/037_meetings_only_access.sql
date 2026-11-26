-- 037: "Meetings only" access for members who join meetings but work on no app.
-- Safe to run more than once.

-- (037) A member who only takes part in meetings: the panel shows them Meetings,
-- Recordings, Inbox and their profile — not the dashboard, tasks, apps,
-- releases, analytics or people. Ignored for admins. Meetings with no apps are
-- stored as a sentinel in app_ids (see NO_APPS_ID in lib/meeting-agenda.ts) and
-- need no schema change.
alter table users add column if not exists meetings_only boolean not null default false;
