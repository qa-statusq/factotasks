-- 067: A member's new release, or a change to a release's task list, waits for an admin. Re-runnable.
--
-- Nothing is created or relinked until an admin approves: the request holds what the member asked for
-- (the release's fields and its task list). Approve = the release is created / its tasks set, exactly as
-- an admin's own save would; send back or withdraw = the request is dropped (Activity keeps the history).
-- Editing other fields (version name, version code, dates, notes) still saves at once.
create table if not exists release_requests (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null check (kind in ('create', 'edit')),
  app_id        uuid not null references apps(id) on delete cascade,
  release_id    uuid references releases(id) on delete cascade,
  platform      text not null check (platform in ('android', 'ios')),
  version_name  text not null,
  payload       jsonb not null default '{}'::jsonb,   -- create: the release fields as sent
  task_ids      uuid[] not null default '{}',          -- the full task list asked for
  note          text,
  requested_by  uuid not null references users(id) on delete cascade,
  requested_at  timestamptz not null default now(),
  check ((kind = 'create') = (release_id is null))
);
-- One waiting change per release (a newer one replaces it); one waiting new version per app + platform + name.
create unique index if not exists release_requests_edit_uidx on release_requests (release_id) where release_id is not null;
create unique index if not exists release_requests_create_uidx on release_requests (app_id, platform, version_name) where kind = 'create';
create index if not exists release_requests_at_idx on release_requests (requested_at);
alter table release_requests enable row level security;
revoke all on table release_requests from anon, authenticated;
grant all on table release_requests to service_role;
