-- 068: A member's edit to a task waits for an admin. Re-runnable.
--
-- Under any approval policy but "none", a member's change to a task's fields (title, description, type,
-- priority, due date, labels, Zoho IDs, estimate, meeting series / meeting, apps, people) is kept here
-- and the task stays as it is until an admin approves (the change is then applied as their own save) or
-- sends it back. One waiting edit per task: a newer edit by a member is merged into it. Status changes
-- keep their own request (tasks.requested_status).
create table if not exists task_edit_requests (
  task_id       uuid primary key references tasks(id) on delete cascade,
  patch         jsonb not null default '{}'::jsonb,   -- the cleaned fields, as an admin's save would apply them
  assignees     uuid[],                                -- the full list of people asked for (null = unchanged)
  note          text,
  requested_by  uuid not null references users(id) on delete cascade,
  requested_at  timestamptz not null default now()
);
create index if not exists task_edit_requests_at_idx on task_edit_requests (requested_at);
alter table task_edit_requests enable row level security;
revoke all on table task_edit_requests from anon, authenticated;
grant all on table task_edit_requests to service_role;
