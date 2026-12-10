-- 056: "My day" morning summary + stale task nudges. Re-runnable.
--
-- task_nudges: one row per task that the daily job has nudged ("Still working on T-123?").
--   nudged_at  = when its assignees were last asked (at most once per N working days)
--   touched_at = when someone answered "Still on it" (counts as activity, so the task is not
--                asked about again for another N working days; nothing goes to the activity log)
-- The morning summary needs no table: a person's "my.day" Inbox row for today is the marker
-- that it was sent, so a second run of the daily job on the same day sends nothing twice.
create table if not exists task_nudges (
  task_id    uuid primary key references tasks(id) on delete cascade,
  nudged_at  timestamptz,
  touched_at timestamptz,
  touched_by uuid references users(id) on delete set null
);
alter table task_nudges enable row level security;
revoke all on table task_nudges from anon, authenticated;
grant all on table task_nudges to service_role;

-- How many working days an "In progress" task may go without a change or comment before its
-- people are asked about it (1-30; the daily job falls back to 3 when it is missing or odd).
insert into app_settings (key, value) values ('stale_nudge_days', '3'::jsonb) on conflict (key) do nothing;
