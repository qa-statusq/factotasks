-- =====================================================================
-- FactoTasks — FRESH INSTALL SCHEMA (single script, re-runnable).
--
-- Run this ONCE in the Supabase SQL editor of a NEW project. Every statement
-- is idempotent (`if not exists` / `create or replace`), so re-running it on
-- an existing database is safe and applies any additions without data loss.
--
-- Access model: the app talks to Postgres EXCLUSIVELY through the server with
-- the service_role key (BYPASSRLS). The anon/authenticated PostgREST roles are
-- never used by a client, so every table has RLS enabled with NO policies
-- (= deny-by-default) and every default grant is revoked — if the anon key
-- ever leaks, PostgREST returns nothing. See the LOCKDOWN section at the end.
-- =====================================================================

create extension if not exists pgcrypto;  -- gen_random_uuid()
create extension if not exists pg_trgm;   -- fast ILIKE search on task titles

-- ---------------------------------------------------------------------
-- Shared trigger: bump updated_at on every UPDATE.
-- ---------------------------------------------------------------------
create or replace function touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- TEAM
-- ---------------------------------------------------------------------
create table if not exists users (
  id                   uuid primary key default gen_random_uuid(),
  email                text not null unique,                 -- stored lower-cased
  password_hash        text not null,                        -- scrypt$salt$hash
  role                 text not null default 'member' check (role in ('admin','member')),
  first_name           text,
  last_name            text,
  -- Which part of the mobile team this person belongs to. Free-text `title`
  -- carries the exact designation ("Senior Android Developer").
  department           text not null default 'android'
                       check (department in ('android','ios','flutter','design','qa','backend','web','marketing','management','other')),
  title                text,
  -- Avatar hue (CSS hex). Assigned at invite time from a fixed palette so
  -- every teammate is distinguishable at a glance across the panel.
  color                text not null default '#4f46e5',
  -- Per-person UI preferences (layout, sort, ranges). Free-form, small (012).
  prefs                jsonb not null default '{}',
  is_active            boolean not null default true,        -- deactivated = cannot sign in, history kept
  must_change_password boolean not null default false,
  token_version        int not null default 0,               -- bump = every session of this user dies
  created_at           timestamptz not null default now(),
  last_login_at        timestamptz
);
alter table users add column if not exists prefs jsonb not null default '{}';
-- (037) Members who only take part in meetings see Meetings + Recordings (+ Inbox, profile) only.
alter table users add column if not exists meetings_only boolean not null default false;
-- (045) The LinkedIn profile-photo feature (044) was removed: clean up wherever 044 ran.
alter table users drop constraint if exists users_linkedin_url_len;
alter table users drop column if exists linkedin_url;
alter table users drop column if exists avatar_v;
drop table if exists user_avatars;

-- DB-backed login throttle + fixed-window rate limiter (serverless-safe).
-- key = "email:<addr>" | "ip:<addr>" | "rl:<action>:<identity>:<bucket>"
create table if not exists auth_throttle (
  key          text primary key,
  fails        int not null default 0,
  locked_until timestamptz,
  updated_at   timestamptz not null default now()
);
create index if not exists auth_throttle_updated_idx on auth_throttle (updated_at);

-- Atomic "count this attempt and tell me the new total" — one round trip, and
-- a parallel burst can no longer slip past a cap (every caller sees its own
-- post-increment value).
create or replace function throttle_hit(p_key text)
returns bigint
language plpgsql
set search_path = public
as $$
declare n bigint;
begin
  insert into auth_throttle (key, fails, updated_at)
  values (p_key, 1, now())
  on conflict (key) do update set fails = auth_throttle.fails + 1, updated_at = now()
  returning fails into n;
  return n;
end;
$$;

-- Workspace-wide key/value settings (approval policy, meeting weekday, …).
create table if not exists app_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
-- `rev` is a change counter bumped by triggers on every content table. The
-- client polls ONE tiny row to learn "something changed since I last looked"
-- instead of re-fetching whole screens blindly.
insert into app_settings (key, value) values ('rev', '0'::jsonb) on conflict (key) do nothing;
insert into app_settings (key, value) values ('approval_policy', '{"mode":"done_only"}'::jsonb) on conflict (key) do nothing;

create or replace function bump_rev()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- `#>> '{}'` unwraps a JSON number OR a JSON string ("0") to plain text; a
  -- non-numeric value falls back to 0 instead of failing every content write
  -- (a bad counter must never block creating a task).
  update app_settings
     set value = to_jsonb(coalesce(nullif(regexp_replace(value #>> '{}', '\D', '', 'g'), '')::bigint, 0) + 1),
         updated_at = now()
   where key = 'rev';
  return null;
end;
$$;

-- Every action by every user — the admin's Activity screen + audit trail.
create table if not exists activity_log (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references users(id) on delete set null,
  user_email  text not null default 'system',  -- denormalized: survives user deletion
  action      text not null,                   -- "task.create", "task.approve", "user.invite", …
  entity_type text,                            -- task | app | release | meeting | user | settings
  entity_id   text,
  summary     text,
  metadata    jsonb,
  ip          text,
  created_at  timestamptz not null default now()
);
create index if not exists activity_created_idx on activity_log (created_at desc, id desc);
create index if not exists activity_user_idx on activity_log (user_id, created_at desc);
create index if not exists activity_entity_idx on activity_log (entity_type, entity_id, created_at desc);

-- (043) Application errors, written by the server and the browser (via the API).
create table if not exists app_errors (
  id      bigserial primary key,
  at      timestamptz not null default now(),
  source  text not null check (source in ('server','client')),
  route   text,
  message text not null,
  stack   text,
  user_id uuid references users(id) on delete set null,
  meta    jsonb not null default '{}'::jsonb
);
create index if not exists app_errors_at_idx on app_errors (at desc);

-- ---------------------------------------------------------------------
-- APPS (one row per product; an app can ship on Android AND iOS)
-- ---------------------------------------------------------------------
create table if not exists apps (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  description    text,
  kind           text not null default 'b2c' check (kind in ('b2c','b2b')),
  status         text not null default 'active' check (status in ('active','maintenance','archived')),
  has_android    boolean not null default true,
  has_ios        boolean not null default false,
  android_package text,                         -- com.example.app  → Play Store link
  ios_bundle_id  text,
  appstore_url   text,                          -- App Store needs the numeric id; stored as a full URL
  color          text not null default '#4f46e5',
  icon_url       text,                           -- store listing icon (Play / App Store), fetched automatically
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint apps_platform_chk check (has_android or has_ios)
);
alter table apps add column if not exists icon_url text; -- (001 → 002 upgrade path)
alter table apps add column if not exists sort_order int not null default 0; -- (014) hand-arranged order, Apps screen
alter table apps add column if not exists icon_android_url text; -- (016) Play listing icon
alter table apps add column if not exists icon_ios_url text;     -- (016) App Store artwork; icon_url = Android first, else iOS
create unique index if not exists apps_name_uq on apps (lower(name));
drop trigger if exists apps_touch on apps;
create trigger apps_touch before update on apps for each row execute function touch_updated_at();

-- Who works on which app (many-to-many) and in what capacity.
create table if not exists app_members (
  app_id     uuid not null references apps(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  app_role   text not null default 'developer'
             check (app_role in ('lead','developer','designer','qa','backend','marketing','other')),
  created_at timestamptz not null default now(),
  primary key (app_id, user_id)
);
create index if not exists app_members_user_idx on app_members (user_id);

-- ---------------------------------------------------------------------
-- RELEASES (version-wise, per platform)
-- ---------------------------------------------------------------------
create table if not exists releases (
  id           uuid primary key default gen_random_uuid(),
  app_id       uuid not null references apps(id) on delete cascade,
  platform     text not null check (platform in ('android','ios')),
  version_name text not null,                   -- "2.4.0"
  build_number text,                            -- versionCode / build
  status       text not null default 'planned'
               check (status in ('planned','in_progress','testing','submitted','released','rolled_back','cancelled')),
  planned_date date,
  released_at  timestamptz,
  description  text,                            -- what's in this version
  notes        text,                            -- internal notes / release notes
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (app_id, platform, version_name)
);
create index if not exists releases_app_idx on releases (app_id, platform, created_at desc);
-- A member asking for "released" under an approval policy parks a request here;
-- an admin approves it (release_review), which also closes the linked tasks.
alter table releases add column if not exists requested_status text check (requested_status in ('released'));
alter table releases add column if not exists requested_by uuid references users(id) on delete set null;
alter table releases add column if not exists requested_at timestamptz;
alter table releases add column if not exists request_note text;
create index if not exists releases_requested_idx on releases (requested_at) where requested_status is not null;
create index if not exists releases_released_idx on releases (released_at desc) where released_at is not null;
create index if not exists releases_created_idx on releases (created_at desc); -- (043) releases list / history order
-- (067) A member's new release, or a change to a release's task list, waits for an admin in release_requests:
-- approve = created / relinked as an admin's own save would; send back or withdraw = dropped.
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
drop trigger if exists releases_touch on releases;
create trigger releases_touch before update on releases for each row execute function touch_updated_at();
-- (042) WHEN a version was marked released (released_at is the release DAY — often back-dated to the
-- planned date). A meeting shows the versions marked released inside its window, so each one is
-- presented in exactly one meeting — never again in the next one, never lost to a closed one.
alter table releases add column if not exists marked_released_at timestamptz;
update releases set marked_released_at = released_at where status = 'released' and marked_released_at is null;
create or replace function releases_mark_released() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'released' and (tg_op = 'INSERT' or old.status is distinct from 'released') then
    new.marked_released_at := now();
  elsif new.status <> 'released' then
    new.marked_released_at := null;
  end if;
  return new;
end
$$;
drop trigger if exists releases_mark_released on releases;
create trigger releases_mark_released before insert or update of status on releases for each row execute function releases_mark_released();


-- ---------------------------------------------------------------------
-- TASKS
-- ---------------------------------------------------------------------
create sequence if not exists task_number_seq;

create table if not exists tasks (
  id               uuid primary key default gen_random_uuid(),
  number           int not null default nextval('task_number_seq') unique, -- human id: T-123
  app_id           uuid references apps(id) on delete set null,          -- NULL = general task
  platform         text check (platform in ('android','ios','both')),    -- only for app tasks
  title            text not null,
  description      text,
  type             text not null default 'feature'
                   check (type in ('feature','bug','improvement','design','qa','release','research','marketing','other')),
  priority         text not null default 'medium' check (priority in ('low','medium','high','urgent')),
  status           text not null default 'todo'
                   check (status in ('todo','in_progress','in_review','on_hold','partial','done','cancelled')),
  status_since     timestamptz not null default now(),   -- when the CURRENT status began
  -- Approval workflow: a member's status change waits here until an admin
  -- approves (status is applied) or rejects (cleared, with a reason).
  requested_status text check (requested_status in ('todo','in_progress','in_review','on_hold','partial','done','cancelled')),
  requested_by     uuid references users(id) on delete set null,
  requested_at     timestamptz,
  request_note     text,
  -- Time tracking (all server-side; the client never writes these):
  started_at       timestamptz,                 -- first time the task entered in_progress
  completed_at     timestamptz,                 -- when the work was finished (= request time if approved later)
  approved_at      timestamptz,                 -- when an admin approved "done"
  approved_by      uuid references users(id) on delete set null,
  active_seconds   bigint not null default 0,   -- total time spent IN in_progress (excluding the current stint)
  due_date         date,
  estimate_hours   numeric(6,2),
  labels           text[] not null default '{}',
  zoho_ids         text[] not null default '{}',  -- (063) Zoho task IDs (e.g. FH-T245), for QA; shown in the release email
  -- Denormalised from task_targets / task_assignees by triggers (009): lets
  -- lists filter "on my apps" / "unassigned" in SQL with a GIN index instead
  -- of shipping id lists around. '{}' = general task / nobody assigned.
  app_ids          uuid[] not null default '{}',
  assignee_ids     uuid[] not null default '{}',
  created_by       uuid references users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
alter table tasks add column if not exists app_ids      uuid[] not null default '{}';
alter table tasks add column if not exists assignee_ids uuid[] not null default '{}';
alter table tasks add column if not exists zoho_ids     text[] not null default '{}';  -- (063)
do $$ begin
  alter table tasks add constraint tasks_zoho_ids_max check (cardinality(zoho_ids) <= 10);
exception when duplicate_object then null; end $$;
create index if not exists tasks_zoho_ids_gin on tasks using gin (zoho_ids);
create index if not exists tasks_app_ids_gin      on tasks using gin (app_ids);
create index if not exists tasks_assignee_ids_gin on tasks using gin (assignee_ids);
create index if not exists tasks_updated_id_idx on tasks (updated_at desc, id desc); -- (023) the default list order
create index if not exists tasks_created_id_idx on tasks (created_at desc, id desc); -- (023) sort=created
create index if not exists tasks_app_idx       on tasks (app_id, status);
create index if not exists tasks_creator_idx   on tasks (created_by);
create index if not exists tasks_due_idx       on tasks (due_date) where status not in ('done','cancelled');
create index if not exists tasks_requested_idx on tasks (requested_at) where requested_status is not null;
create index if not exists tasks_completed_idx on tasks (completed_at desc) where completed_at is not null;
drop index if exists tasks_created_idx; -- (043) a prefix of tasks_created_id_idx
create index if not exists tasks_due_number_idx on tasks (due_date, number desc); -- (043) list sort=due
-- (040) Priority as a sortable number (urgent 0 … low 3): the task list orders by it IN SQL, so
-- "sort by priority" is right across pages, not just within the loaded one.
alter table tasks add column if not exists priority_order smallint generated always as (case priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end) stored;
create index if not exists tasks_priority_order_idx on tasks (priority_order, due_date, number desc);
-- Upgrades from before 005: widen the status checks for 'partial' (partly released).
alter table tasks drop constraint if exists tasks_status_check;
alter table tasks add constraint tasks_status_check check (status in ('todo','in_progress','in_review','on_hold','partial','done','cancelled'));
alter table tasks drop constraint if exists tasks_requested_status_check;
alter table tasks add constraint tasks_requested_status_check check (requested_status in ('todo','in_progress','in_review','on_hold','partial','done','cancelled'));

-- Where a task ships: one row per app × platform it must land on. A fix for
-- "EPFO" across 4 Android apps and 2 iOS apps is one task with six targets,
-- each linked to its own release and released on its own date. tasks.app_id /
-- tasks.platform stay as a summary (the first app, and android/ios/both) for
-- grouping and older readers. A task with no targets is a general task.
create table if not exists task_targets (
  task_id     uuid not null references tasks(id) on delete cascade,
  app_id      uuid not null references apps(id) on delete cascade,
  platform    text not null check (platform in ('android','ios')),
  release_id  uuid references releases(id) on delete set null,
  released_at timestamptz,
  primary key (task_id, app_id, platform)
);
create index if not exists task_targets_app_idx     on task_targets (app_id, platform);
create index if not exists task_targets_release_idx on task_targets (release_id) where release_id is not null;

-- (036) A GENERAL task can still be about apps: "Update the privacy policy" for InOut and
-- factoTime. Those apps are listed here — no platform, no version, never released — and,
-- like targets, they put the task on those apps (tasks.app_ids): their members see it,
-- their meetings carry it, it shows on their slide (one app) or "Across apps" (several).
-- A task has targets (an app task) OR general apps, never both (the API keeps it so).
create table if not exists task_general_apps (
  task_id uuid not null references tasks(id) on delete cascade,
  app_id  uuid not null references apps(id) on delete cascade,
  primary key (task_id, app_id)
);
create index if not exists task_general_apps_app_idx on task_general_apps (app_id);
create index if not exists tasks_title_trgm    on tasks using gin (title gin_trgm_ops);
drop trigger if exists tasks_touch on tasks;
create trigger tasks_touch before update on tasks for each row execute function touch_updated_at();

create table if not exists task_assignees (
  task_id     uuid not null references tasks(id) on delete cascade,
  user_id     uuid not null references users(id) on delete cascade,
  assigned_by uuid references users(id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (task_id, user_id)
);
create index if not exists task_assignees_user_idx on task_assignees (user_id);

-- (023) Keep tasks.app_ids / tasks.assignee_ids in step with their tables — once per
-- statement over the rows it touched, not once per row (one UPDATE of tasks per
-- save instead of one per target or assignee, and one change-counter bump).
create or replace function task_sync_app_ids_stmt()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- (036) The apps a task is on: where it ships (targets) and the apps a general task is about.
  -- (039) Only where the list really changes: a release link or shipped-stamp on a target must
  -- not rewrite the task (it touched updated_at and reshuffled "recently updated" lists).
  update tasks t set app_ids = s.ids
  from (
    select c.task_id, coalesce((select array_agg(distinct x.app_id order by x.app_id) from (select app_id from task_targets where task_id = c.task_id union select app_id from task_general_apps where task_id = c.task_id) x), '{}'::uuid[]) as ids
    from (select distinct task_id from changed_rows) c
  ) s
  where t.id = s.task_id and t.app_ids is distinct from s.ids;
  return null;
end;
$$;
drop trigger if exists task_targets_arrays on task_targets;
drop trigger if exists task_targets_arrays_ins on task_targets;
drop trigger if exists task_targets_arrays_upd on task_targets;
drop trigger if exists task_targets_arrays_del on task_targets;
create trigger task_targets_arrays_ins after insert on task_targets referencing new table as changed_rows for each statement execute function task_sync_app_ids_stmt();
create trigger task_targets_arrays_upd after update on task_targets referencing new table as changed_rows for each statement execute function task_sync_app_ids_stmt();
create trigger task_targets_arrays_del after delete on task_targets referencing old table as changed_rows for each statement execute function task_sync_app_ids_stmt();
drop trigger if exists task_general_apps_arrays_ins on task_general_apps;
drop trigger if exists task_general_apps_arrays_del on task_general_apps;
create trigger task_general_apps_arrays_ins after insert on task_general_apps referencing new table as changed_rows for each statement execute function task_sync_app_ids_stmt();
create trigger task_general_apps_arrays_del after delete on task_general_apps referencing old table as changed_rows for each statement execute function task_sync_app_ids_stmt();

create or replace function task_sync_assignee_ids_stmt()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  update tasks t set assignee_ids = s.ids
  from (
    select c.task_id, coalesce((select array_agg(distinct x.user_id order by x.user_id) from task_assignees x where x.task_id = c.task_id), '{}'::uuid[]) as ids
    from (select distinct task_id from changed_rows) c
  ) s
  where t.id = s.task_id and t.assignee_ids is distinct from s.ids;
  return null;
end;
$$;
drop trigger if exists task_assignees_arrays on task_assignees;
drop trigger if exists task_assignees_arrays_ins on task_assignees;
drop trigger if exists task_assignees_arrays_upd on task_assignees;
drop trigger if exists task_assignees_arrays_del on task_assignees;
create trigger task_assignees_arrays_ins after insert on task_assignees referencing new table as changed_rows for each statement execute function task_sync_assignee_ids_stmt();
create trigger task_assignees_arrays_upd after update on task_assignees referencing new table as changed_rows for each statement execute function task_sync_assignee_ids_stmt();
create trigger task_assignees_arrays_del after delete on task_assignees referencing old table as changed_rows for each statement execute function task_sync_assignee_ids_stmt();

-- Backfill once (idempotent).
update tasks t set app_ids = coalesce((select array_agg(distinct x.app_id order by x.app_id) from (select app_id from task_targets where task_id = t.id union select app_id from task_general_apps where task_id = t.id) x), '{}'::uuid[])
where t.app_ids is distinct from coalesce((select array_agg(distinct x.app_id order by x.app_id) from (select app_id from task_targets where task_id = t.id union select app_id from task_general_apps where task_id = t.id) x), '{}'::uuid[]);
update tasks t set assignee_ids = coalesce((select array_agg(distinct x.user_id order by x.user_id) from task_assignees x where x.task_id = t.id), '{}'::uuid[])
where t.assignee_ids is distinct from coalesce((select array_agg(distinct x.user_id order by x.user_id) from task_assignees x where x.task_id = t.id), '{}'::uuid[]);

-- Every status event: direct changes, requests, approvals, rejections.
create table if not exists task_status_log (
  id          uuid primary key default gen_random_uuid(),
  task_id     uuid not null references tasks(id) on delete cascade,
  kind        text not null check (kind in ('change','request','approve','reject','withdraw')),
  from_status text,
  to_status   text,
  actor_id    uuid references users(id) on delete set null,
  note        text,
  created_at  timestamptz not null default now()
);
create index if not exists task_status_log_task_idx on task_status_log (task_id, created_at desc);

-- (068) A member's edit to a task waits in task_edit_requests until an admin approves (one per task, merged).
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

-- (069) Standups, store reviews, crash / ANR rates, client share links, and a once-a-period job claim.
--
-- job_claim(key, value): a cron job runs once per period (a day, a week). The claim is one atomic upsert on
-- app_settings (key = the job, value = the period, e.g. '2026-12-18'); two overlapping cron runs can't both win.
create or replace function job_claim(p_key text, p_value text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into app_settings (key, value) values (p_key, to_jsonb(p_value))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where app_settings.value is distinct from excluded.value;
  return found;
end;
$$;
revoke all on function job_claim(text, text) from public, anon, authenticated;
grant execute on function job_claim(text, text) to service_role;

-- Standup without a meeting: each person's answer for a day (what today, anything blocking, what got done).
create table if not exists standups (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references users(id) on delete cascade,
  day            date not null,
  today_task_ids uuid[] not null default '{}',
  today_note     text,
  done_task_ids  uuid[] not null default '{}',
  done_note      text,
  blocker        text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, day)
);
create index if not exists standups_day_idx on standups (day);
alter table standups enable row level security;
revoke all on table standups from anon, authenticated;
grant all on table standups to service_role;

-- Store reviews, read from Google Play (Play Console access) and the App Store (public feed). `topic` is a
-- short label the AI gives each review once ("Login crash", "Too many ads"), so complaints can be grouped.
create table if not exists store_reviews (
  id          uuid primary key default gen_random_uuid(),
  app_id      uuid not null references apps(id) on delete cascade,
  platform    text not null check (platform in ('android','ios')),
  review_id   text not null,
  author      text,
  rating      int check (rating between 1 and 5),
  title       text,
  body        text,
  version     text,
  reviewed_at timestamptz,
  topic       text,
  created_at  timestamptz not null default now(),
  unique (app_id, platform, review_id)
);
create index if not exists store_reviews_app_idx on store_reviews (app_id, platform, reviewed_at desc);
create index if not exists store_reviews_untopiced_idx on store_reviews (created_at) where topic is null;
alter table store_reviews enable row level security;
revoke all on table store_reviews from anon, authenticated;
grant all on table store_reviews to service_role;

-- Crash and ANR rates per Android version and day (Play Console's Android vitals).
create table if not exists app_vitals (
  app_id       uuid not null references apps(id) on delete cascade,
  platform     text not null default 'android' check (platform in ('android','ios')),
  version_code text not null,
  day          date not null,
  crash_rate   numeric,
  anr_rate     numeric,
  users        int,
  fetched_at   timestamptz not null default now(),
  primary key (app_id, platform, version_code, day)
);
alter table app_vitals enable row level security;
revoke all on table app_vitals from anon, authenticated;
grant all on table app_vitals to service_role;
-- A version whose crash or ANR rate went above the previous one is announced once.
alter table releases add column if not exists vitals_alerted_at timestamptz;

-- Client / stakeholder view: a read-only link per app (no sign-in). Only the token's hash is kept.
create table if not exists share_links (
  id             uuid primary key default gen_random_uuid(),
  app_id         uuid not null references apps(id) on delete cascade,
  token_hash     text not null unique,
  label          text,
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  revoked_at     timestamptz,
  last_viewed_at timestamptz,
  views          int not null default 0
);
create index if not exists share_links_app_idx on share_links (app_id, created_at desc);
alter table share_links enable row level security;
revoke all on table share_links from anon, authenticated;
grant all on table share_links to service_role;

create table if not exists task_comments (
  id         uuid primary key default gen_random_uuid(),
  task_id    uuid not null references tasks(id) on delete cascade,
  user_id    uuid references users(id) on delete set null,
  body       text not null,
  created_at timestamptz not null default now(),
  edited_at  timestamptz
);
create index if not exists task_comments_task_idx on task_comments (task_id, created_at);

create table if not exists task_attachments (
  id           uuid primary key default gen_random_uuid(),
  task_id      uuid not null references tasks(id) on delete cascade,
  uploaded_by  uuid references users(id) on delete set null,
  file_name    text not null,
  mime         text not null,
  size_bytes   int not null,
  storage_path text unique,                   -- object key in the private `attachments` bucket (uploads before 020)
  drive_file_id text,                         -- (020) the file on the Google Shared Drive (uploads since 020)
  width        int,
  height       int,
  created_at   timestamptz not null default now()
);
create index if not exists task_attachments_task_idx on task_attachments (task_id, created_at);
-- (036) An office document's PDF preview, made once on first view and kept beside it.
alter table task_attachments add column if not exists preview_file_id text;

-- ---------------------------------------------------------------------
-- WEEKLY MEETINGS (MOM)
-- ---------------------------------------------------------------------
-- A series groups meetings of one kind ("Weekly sync", "FactoTime release
-- review"). The agenda window and carry-forward are computed WITHIN a series.
create table if not exists meeting_series (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  color      text not null default '#1c1c1a',
  app_ids    uuid[] not null default '{}',   -- default scope for new meetings in this series
  app_order  uuid[] not null default '{}',   -- presentation order of apps in this series' meetings (013)
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table meeting_series add column if not exists app_order uuid[] not null default '{}';
alter table meeting_series add column if not exists auto_close boolean not null default true; -- (021) meetings close by themselves after their day
-- (036) Repeats: a weekly meeting the panel creates by itself the day before.
-- recur_weekday 1 = Monday … 7 = Sunday (null = not repeating), recur_time 'HH:MM'
-- India time, recur_last = the latest meeting day it created (never twice).
alter table meeting_series add column if not exists recur_weekday smallint check (recur_weekday between 1 and 7);
alter table meeting_series add column if not exists recur_time text check (recur_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
alter table meeting_series add column if not exists recur_last date;
create unique index if not exists meeting_series_name_idx on meeting_series (lower(name));
drop trigger if exists meeting_series_touch on meeting_series;
create trigger meeting_series_touch before update on meeting_series for each row execute function touch_updated_at();

-- Attached to a meeting series (010): the task joins that series' meetings
-- like an app task — pending until done, done in the window it finished. This
-- is the ONLY way a general (no-app) task reaches a meeting automatically.
-- (Added here, after meeting_series exists, because tasks is created earlier.)
alter table tasks add column if not exists series_id uuid references meeting_series(id) on delete set null;
create index if not exists tasks_series_idx on tasks (series_id) where series_id is not null;

create table if not exists meetings (
  id           uuid primary key default gen_random_uuid(),
  title        text not null,
  held_at      timestamptz not null,
  series_id    uuid references meeting_series(id) on delete set null,
  app_ids      uuid[] not null default '{}',     -- scope: empty = every app
  notes        text,                            -- general minutes (free text)
  status       text not null default 'open' check (status in ('open','finalized')),
  finalized_at timestamptz,
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists meetings_held_idx on meetings (held_at desc);
-- Upgrades from before 003: add the columns, and put old meetings in one series.
alter table meetings add column if not exists series_id uuid references meeting_series(id) on delete set null;
alter table meetings add column if not exists auto_close boolean; -- (021) per-meeting override; null = follow the series
alter table meetings add column if not exists app_ids uuid[] not null default '{}';
-- (024) General tasks join a meeting by attachment or by hand only, so the old per-scope switch is gone.
alter table meetings drop column if exists include_general;
alter table meeting_series drop column if exists include_general;
create unique index if not exists meetings_one_open_per_series on meetings (series_id) where status = 'open'; -- (023)
create index if not exists meetings_series_idx on meetings (series_id, held_at desc);
insert into meeting_series (name) select 'Weekly sync' where not exists (select 1 from meeting_series);
-- (038) A meeting with no series is a ONE-TIME meeting (its people in meeting_members),
-- so meetings without a series are no longer folded into the oldest one on re-run.
drop trigger if exists meetings_touch on meetings;
create trigger meetings_touch before update on meetings for each row execute function touch_updated_at();

-- A minute line: tied to a task (status remark, decision, blocker) or free-standing.
create table if not exists meeting_notes (
  id         uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references meetings(id) on delete cascade,
  task_id    uuid references tasks(id) on delete cascade,
  user_id    uuid references users(id) on delete set null,   -- person the note concerns (optional)
  kind       text not null default 'note' check (kind in ('note','decision','action','blocker')),
  body       text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table meeting_notes add column if not exists link_url   text check (link_url is null or (length(link_url) <= 2000 and link_url ~* '^https?://'));  -- (018) a finding, doc or ticket behind the note
alter table meeting_notes add column if not exists link_label text check (link_label is null or length(link_label) <= 60);                             -- (018) button text; "Click here" when empty
create index if not exists meeting_notes_meeting_idx on meeting_notes (meeting_id, created_at);
create index if not exists meeting_notes_task_idx on meeting_notes (task_id, created_at desc) where task_id is not null;
drop trigger if exists meeting_notes_touch on meeting_notes;
create trigger meeting_notes_touch before update on meeting_notes for each row execute function touch_updated_at();

-- (019) Recordings of presented meetings (files on the Google Shared Drive) and who they were shared with.
create table if not exists meeting_recordings (
  id            uuid primary key default gen_random_uuid(),
  meeting_id    uuid not null references meetings(id) on delete cascade,
  name          text not null,
  mime          text not null default 'video/webm',
  size_bytes    bigint not null default 0,
  duration_sec  int,
  status        text not null default 'uploading' check (status in ('uploading','ready','failed')),
  drive_file_id text,                       -- set once Google has the whole file
  upload_uri    text,                       -- resumable session while uploading (server-side only)
  recorded_by   uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists meeting_recordings_meeting_idx on meeting_recordings (meeting_id, created_at desc);
-- (034) A recording's seek index: where each keyframe cluster starts and at what time
-- (browser-recorded WebM has none; built once per recording by the panel).
alter table meeting_recordings add column if not exists seek_index jsonb;
drop trigger if exists meeting_recordings_touch on meeting_recordings;
create trigger meeting_recordings_touch before update on meeting_recordings for each row execute function touch_updated_at();
drop trigger if exists meeting_recordings_rev on meeting_recordings;
create trigger meeting_recordings_rev after insert or update or delete on meeting_recordings for each statement execute function bump_rev();

-- (034) Files attached to a meeting — on the team's Shared Drive like task files,
-- shown on the meeting page and in its presentation.
create table if not exists meeting_attachments (
  id            uuid primary key default gen_random_uuid(),
  meeting_id    uuid not null references meetings(id) on delete cascade,
  uploaded_by   uuid references users(id) on delete set null,
  file_name     text not null,
  mime          text not null,
  size_bytes    bigint not null,
  drive_file_id text not null,
  width         int,
  height        int,
  created_at    timestamptz not null default now()
);
create index if not exists meeting_attachments_meeting_idx on meeting_attachments (meeting_id, created_at);
-- (035) The note asked when files are added (the item's title), and which upload they came in.
alter table meeting_attachments add column if not exists note text;
alter table meeting_attachments add column if not exists group_id uuid;
update meeting_attachments set group_id = id where group_id is null;
create index if not exists meeting_attachments_group_idx on meeting_attachments (meeting_id, group_id);
alter table meeting_attachments add column if not exists preview_file_id text; -- (036) see task_attachments
drop trigger if exists meeting_attachments_rev on meeting_attachments;
create trigger meeting_attachments_rev after insert or update or delete on meeting_attachments for each statement execute function bump_rev();

create table if not exists recording_shares (
  id            uuid primary key default gen_random_uuid(),
  recording_id  uuid not null references meeting_recordings(id) on delete cascade,
  email         text not null,
  permission_id text,                       -- Drive permission, removed on revoke
  message       text,
  shared_by     uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (recording_id, email)
);
create index if not exists recording_shares_recording_idx on recording_shares (recording_id, created_at);

-- (071) Public clips: one part of a recording saved as its own file behind a revocable link.
create table if not exists recording_clips (
  id             uuid primary key default gen_random_uuid(),
  recording_id   uuid not null references meeting_recordings(id) on delete cascade,
  title          text not null,
  from_sec       numeric not null,
  to_sec         numeric not null,
  mime           text not null,
  size_bytes     bigint not null default 0,
  drive_file_id  text,                       -- null once the link is off and the file is gone
  token_hash     text not null unique,
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz,                -- null = until it is turned off
  revoked_at     timestamptz,
  last_viewed_at timestamptz,
  views          int not null default 0,
  check (to_sec > from_sec)
);
create index if not exists recording_clips_recording_idx on recording_clips (recording_id, created_at desc);
create index if not exists recording_clips_files_idx on recording_clips (created_at) where drive_file_id is not null;
alter table recording_clips enable row level security;
revoke all on table recording_clips from anon, authenticated;
grant all on table recording_clips to service_role;
-- (072) A link to the WHOLE recording plays the recording's own video: it never holds a file of its own.
alter table recording_clips add column if not exists whole boolean not null default false;
alter table recording_clips drop constraint if exists recording_clips_whole_file;
alter table recording_clips add constraint recording_clips_whole_file check (not whole or drive_file_id is null);

-- (021) The team members who take part in a series: they see its meetings and recordings,
-- present / print / record / add tasks and move their own tasks; the rest stays with admins.
create table if not exists meeting_series_members (
  series_id  uuid not null references meeting_series(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  added_by   uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (series_id, user_id)
);
create index if not exists meeting_series_members_user_idx on meeting_series_members (user_id);
drop trigger if exists meeting_series_members_rev on meeting_series_members;
create trigger meeting_series_members_rev after insert or update or delete on meeting_series_members for each statement execute function bump_rev();

-- (038) The people of a ONE-TIME meeting (series_id is null): they get that meeting
-- and its recordings the way series members get their series' meetings.
create table if not exists meeting_members (
  meeting_id uuid not null references meetings(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  added_by   uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (meeting_id, user_id)
);
create index if not exists meeting_members_user_idx on meeting_members (user_id);
drop trigger if exists meeting_members_rev on meeting_members;
create trigger meeting_members_rev after insert or update or delete on meeting_members for each statement execute function bump_rev();

-- (041) The meeting a task was GIVEN in (a label for the admin's "did everyone add their tasks?"
-- check — no visibility or window effect), the admin's "checked" mark, and the last MOM mail.
alter table tasks add column if not exists origin_meeting_id uuid references meetings(id) on delete set null;
create index if not exists tasks_origin_meeting_idx on tasks (origin_meeting_id) where origin_meeting_id is not null;
alter table meetings add column if not exists tasks_checked_at timestamptz;
alter table meetings add column if not exists tasks_checked_by uuid references users(id) on delete set null;
alter table meetings add column if not exists mom jsonb;
-- Who besides admins may edit and finalize a meeting's MOM draft (making it and unfinalizing stay
-- with admins): per series, and per one-time meeting (series_id null). Must be people of the meeting.
alter table meeting_series add column if not exists mom_editor_ids uuid[] not null default '{}';
-- (048) The series' MOM format: timeline (completion dates, in progress, on hold…) or points ("Topic: …", no dates).
alter table meeting_series add column if not exists mom_template text not null default 'timeline';
do $$ begin
  alter table meeting_series add constraint meeting_series_mom_template_chk check (mom_template in ('timeline','points'));
exception when duplicate_object then null; end $$;
-- (046 → 047) Series banners were added and then removed: drop their columns if a database still has them.
alter table meeting_series drop column if exists banner_file_id;
alter table meeting_series drop column if exists banner_mime;
alter table meeting_series drop column if exists banner_size;
alter table meeting_series drop column if exists banner_at;
alter table meetings add column if not exists mom_editor_ids uuid[] not null default '{}';

-- (041) A recording's transcript, made piece by piece, then a summary and the action items.
create table if not exists recording_transcripts (
  recording_id uuid primary key references meeting_recordings(id) on delete cascade,
  status       text not null default 'running' check (status in ('running','done','failed')),
  piece_sec    int not null default 1200,
  piece_count  int not null default 0,
  pieces       jsonb not null default '[]'::jsonb,   -- [{ i, text }] in order
  summary      text,
  action_items jsonb not null default '[]'::jsonb,   -- [{ text, owner, due }]
  error        text,
  model        text,
  created_by   uuid references users(id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists recording_transcripts_running_idx on recording_transcripts (updated_at) where status = 'running'; -- (043) idle runner sweep
-- (061) The whole recording's time index ("what was discussed when"), copied from the parts once all have it:
-- null = not indexed yet (the store-check cron fills older recordings in), [] = nothing could be picked out.
alter table recording_transcripts add column if not exists topics jsonb;
create index if not exists recording_transcripts_untopiced_idx on recording_transcripts (updated_at) where status = 'done' and topics is null;
drop trigger if exists recording_transcripts_touch on recording_transcripts;
create trigger recording_transcripts_touch before update on recording_transcripts for each row execute function touch_updated_at();
drop trigger if exists recording_transcripts_rev on recording_transcripts;
create trigger recording_transcripts_rev after insert or update or delete on recording_transcripts for each statement execute function bump_rev();

-- Tasks pinned to a meeting by hand, regardless of app or date. A task can
-- sit in any number of meetings.
create table if not exists meeting_tasks (
  meeting_id uuid not null references meetings(id) on delete cascade,
  task_id    uuid not null references tasks(id) on delete cascade,
  added_by   uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (meeting_id, task_id)
);
alter table meeting_tasks add column if not exists given boolean not null default false; -- (070) existed already and was given again in this meeting (a plain pin is only an agenda item)
create index if not exists meeting_tasks_task_idx on meeting_tasks (task_id);

-- ---------------------------------------------------------------------
-- IN-APP NOTIFICATIONS
-- ---------------------------------------------------------------------
create table if not exists notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  kind       text not null,          -- task.assigned | task.requested | task.approved | task.rejected | task.comment | task.due | release.*
  task_id    uuid references tasks(id) on delete cascade,
  actor_id   uuid references users(id) on delete set null,
  message    text not null,
  read_at    timestamptz,
  created_at timestamptz not null default now(),
  url        text                     -- (060) where a row without a task leads (e.g. "My day"); null = default
);
-- (060) for databases made before the column.
alter table notifications add column if not exists url text;
-- (043) Inbox keyset (user_id, created_at desc, id desc) — replaces notifications_user_idx (its prefix).
create index if not exists notifications_user_created_idx on notifications (user_id, created_at desc, id desc);
drop index if exists notifications_user_idx;
create index if not exists notifications_unread_idx on notifications (user_id) where read_at is null;
create index if not exists notifications_created_idx on notifications (created_at);           -- (043) daily trim
create index if not exists notifications_kind_created_idx on notifications (kind, created_at); -- (043) reminder / de-dupe lookups
create index if not exists notifications_task_idx on notifications (task_id) where task_id is not null; -- (043) cascade from tasks

-- (032) One row per sign-in, so a person can see where they are signed in and
-- end one session without ending the others. The session token carries the
-- row's id; a revoked row (or one from an older token_version) no longer
-- verifies. Rows older than the 7-day token life are swept by the daily job.
create table if not exists user_sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users(id) on delete cascade,
  token_version int not null default 0,
  user_agent    text,
  ip            text,
  created_at    timestamptz not null default now(),
  last_seen     timestamptz not null default now(),
  revoked_at    timestamptz
);
create index if not exists user_sessions_user_idx on user_sessions (user_id, created_at desc);
create index if not exists user_sessions_created_idx on user_sessions (created_at); -- (043) daily trim

-- Browser push subscriptions (Web Push / VAPID). One row per browser.
create table if not exists push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_used  timestamptz
);
create index if not exists push_subscriptions_user_idx on push_subscriptions (user_id);

-- (033) A target linked to a version that is ALREADY released ships with it: it takes
-- that version's release time. (Releasing stamps the targets linked at that moment;
-- one linked afterwards — a task attached to v2.9.6 after v2.9.6 went out — was left
-- unticked.) Moving a target to another version follows that version.
create or replace function task_target_release_stamp()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.release_id is not null and (tg_op = 'INSERT' or new.release_id is distinct from old.release_id) then
    new.released_at := coalesce((select r.released_at from releases r where r.id = new.release_id and r.status = 'released'), new.released_at);
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- CHANGE COUNTER triggers (see app_settings.rev)
-- ---------------------------------------------------------------------
drop trigger if exists tasks_rev on tasks;
create trigger tasks_rev after insert or update or delete on tasks for each statement execute function bump_rev();
drop trigger if exists task_assignees_rev on task_assignees;
create trigger task_assignees_rev after insert or update or delete on task_assignees for each statement execute function bump_rev();
drop trigger if exists task_comments_rev on task_comments;
create trigger task_comments_rev after insert or update or delete on task_comments for each statement execute function bump_rev();
drop trigger if exists task_general_apps_rev on task_general_apps;
create trigger task_general_apps_rev after insert or update or delete on task_general_apps for each statement execute function bump_rev();
drop trigger if exists task_attachments_rev on task_attachments;
create trigger task_attachments_rev after insert or update or delete on task_attachments for each statement execute function bump_rev();
drop trigger if exists releases_rev on releases;
create trigger releases_rev after insert or update or delete on releases for each statement execute function bump_rev();
drop trigger if exists meetings_rev on meetings;
create trigger meetings_rev after insert or update or delete on meetings for each statement execute function bump_rev();
drop trigger if exists meeting_notes_rev on meeting_notes;
create trigger meeting_notes_rev after insert or update or delete on meeting_notes for each statement execute function bump_rev();
drop trigger if exists task_targets_release_stamp on task_targets;
create trigger task_targets_release_stamp before insert or update of release_id on task_targets for each row execute function task_target_release_stamp();
drop trigger if exists task_targets_rev on task_targets;
create trigger task_targets_rev after insert or update or delete on task_targets for each statement execute function bump_rev();
drop trigger if exists meeting_series_rev on meeting_series;
create trigger meeting_series_rev after insert or update or delete on meeting_series for each statement execute function bump_rev();
drop trigger if exists meeting_tasks_rev on meeting_tasks;
create trigger meeting_tasks_rev after insert or update or delete on meeting_tasks for each statement execute function bump_rev();
drop trigger if exists apps_rev on apps;
create trigger apps_rev after insert or update or delete on apps for each statement execute function bump_rev();
-- (022) The rest of what a screen can show. users: only the columns a screen paints
-- (sign-ins and personal preferences would make every tab refetch for nothing);
-- notifications / activity_log: inserts only; app_settings: every row but the counter itself.
drop trigger if exists users_rev on users;
create trigger users_rev after insert or delete or update of role, first_name, last_name, department, title, color, is_active, meetings_only on users for each statement execute function bump_rev();
drop trigger if exists app_members_rev on app_members;
create trigger app_members_rev after insert or update or delete on app_members for each statement execute function bump_rev();
drop trigger if exists recording_shares_rev on recording_shares;
create trigger recording_shares_rev after insert or update or delete on recording_shares for each statement execute function bump_rev();
drop trigger if exists notifications_rev on notifications;
create trigger notifications_rev after insert on notifications for each statement execute function bump_rev();
-- (023) Entity-bound rows ride on their entity's own trigger; sign-ins, sign-outs
-- and the daily job change nothing a screen paints. Only standalone entries
-- (settings, arrange apps…) move the counter.
drop trigger if exists activity_log_rev on activity_log;
create trigger activity_log_rev after insert on activity_log for each row
  when (new.entity_type is null and new.action not like 'auth.%' and new.action not like 'cron.%')
  execute function bump_rev();
drop trigger if exists app_settings_rev on app_settings;
create trigger app_settings_rev after insert or update on app_settings for each row when (new.key <> 'rev' and new.key not like 'lease:%') execute function bump_rev();

-- =====================================================================
-- JSON SHAPES shared by every aggregate RPC below. The server returns these
-- verbatim, so the client sees ONE consistent card shape everywhere.
-- =====================================================================
create or replace function user_brief(u users)
returns jsonb
language sql
stable
parallel safe
as $$
  select jsonb_build_object(
    'id', u.id,
    'name', coalesce(nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), split_part(u.email, '@', 1)),
    'first_name', u.first_name,
    'last_name', u.last_name,
    'email', u.email,
    'color', u.color,
    'department', u.department,
    'is_active', u.is_active
  );
$$;


-- =====================================================================
-- VISIBILITY — a member's world is the apps they belong to. Admins see all.
-- (008: assigned/created tasks on other apps are no longer visible.)
-- =====================================================================
-- Apps a member belongs to.
create or replace function visible_app_ids(p_user uuid)
returns uuid[]
language sql
stable
set search_path = public
as $$
  select coalesce(array_agg(app_id), '{}'::uuid[]) from app_members where user_id = p_user;
$$;

-- (023) The visibility rule on a row: p_user null = everything; otherwise
-- an app task on one of p_apps, or a general task the person is on or created.
-- (026) No SET clause, so the planner can inline it into every list and pack
-- (a SET blocks inlining); it reads no tables, only the row and operators.
create or replace function task_row_visible(t tasks, p_user uuid, p_apps uuid[])
returns boolean
language sql
immutable
as $$
  select p_user is null
      or (t.app_ids <> '{}'::uuid[] and t.app_ids && p_apps)
      or (t.app_ids = '{}'::uuid[] and (p_user = any(t.assignee_ids) or t.created_by = p_user));
$$;

-- A member sees an app task when it targets one of their apps, and a general
-- (no-app) task only when they are assigned to it or created it (011). Being
-- assigned to a task on an app you were taken off does not keep it visible
-- (the API un-assigns you at that point).
create or replace function task_visible(p_task uuid, p_user uuid)
returns boolean
language sql
stable
set search_path = public
as $$
  select task_row_visible(t, p_user, visible_app_ids(p_user)) from tasks t where t.id = p_task;
$$;

create or replace function visible_task_ids(p_user uuid)
returns setof uuid
language sql
stable
set search_path = public
as $$
  with va as (select visible_app_ids(p_user) as ids)
  select t.id from tasks t, va where task_row_visible(t, p_user, va.ids);
$$;

create or replace function task_card(t tasks)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'id', t.id,
    'number', t.number,
    'title', t.title,
    'description', left(t.description, 600),
    'status', t.status,
    'priority', t.priority,
    'type', t.type,
    'platform', t.platform,
    'due_date', t.due_date,
    'labels', to_jsonb(t.labels),
    'zoho_ids', to_jsonb(t.zoho_ids),
    'created_at', t.created_at,
    'updated_at', t.updated_at,
    'status_since', t.status_since,
    'started_at', t.started_at,
    'completed_at', t.completed_at,
    'approved_at', t.approved_at,
    'active_seconds', t.active_seconds,
    'estimate_hours', t.estimate_hours,
    'requested_status', t.requested_status,
    'requested_at', t.requested_at,
    'request_note', t.request_note,
    'requested_by', (select user_brief(u) from users u where u.id = t.requested_by),
    'app', (select jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url, 'has_android', a.has_android, 'has_ios', a.has_ios)
              from apps a where a.id = t.app_id),
    'series', (select jsonb_build_object('id', ms.id, 'name', ms.name, 'color', ms.color) from meeting_series ms where ms.id = t.series_id),
    'targets', coalesce(tg.targets, '[]'::jsonb),
    'release_progress', jsonb_build_object('released', tg.released, 'total', tg.total),
    -- (036) A general task's apps (no platforms, never released).
    'general_apps', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url) order by a.sort_order, a.name)
      from task_general_apps g join apps a on a.id = g.app_id where g.task_id = t.id
    ), '[]'::jsonb),
    'assignees', coalesce((select jsonb_agg(user_brief(u) order by u.first_name, u.email)
                             from task_assignees ta join users u on u.id = ta.user_id
                            where ta.task_id = t.id), '[]'::jsonb),
    'created_by', (select user_brief(u) from users u where u.id = t.created_by),
    'comment_count', (select count(*) from task_comments c where c.task_id = t.id),
    'attachment_count', (select count(*) from task_attachments x where x.task_id = t.id)
  )
  from (
    -- (043) Targets and their progress in one scan (FKs guarantee the app; release_id is nulled with its release).
    select jsonb_agg(jsonb_build_object(
             'app', jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url),
             'platform', tt.platform,
             'release', case when r.id is null then null
                             else jsonb_build_object('id', r.id, 'version_name', r.version_name, 'platform', r.platform, 'status', r.status, 'planned_date', r.planned_date) end,
             'released_at', tt.released_at
           ) order by a.sort_order, a.name, tt.platform) as targets,
           count(*) filter (where tt.released_at is not null) as released,
           count(*) as total
    from task_targets tt join apps a on a.id = tt.app_id left join releases r on r.id = tt.release_id
    where tt.task_id = t.id
  ) tg;
$$;

-- =====================================================================
-- STATUS TRANSITIONS — atomic, with time tracking and the audit log, so the
-- server never does a read-modify-write that two concurrent clicks can race.
-- =====================================================================

-- Apply a status (direct change by an admin/owner, or an approval). Returns the
-- updated row. p_completed_at lets an APPROVAL back-date completion to when the
-- member actually finished (their request time) rather than when the admin
-- clicked approve.
-- Working seconds between two instants: Mon–Fri, 09:00–13:00 and 13:45–18:45 IST
-- (lunch left out). Every duration in the panel is measured on this clock; the
-- panel's own copy is src/lib/work-time.ts — change both together. (025)
create or replace function work_seconds(p_from timestamptz, p_to timestamptz)
returns bigint
language sql
stable
parallel safe
as $$
  -- W(t) = working seconds from Monday 1970-01-05 00:00 IST to t (IST has no
  -- DST, so whole weeks are exactly 5 x 9 h); the span is W(to) - W(from).
  -- One expression with no FROM and no SET clause, so the planner inlines it
  -- into analytics queries (026: ~10x faster than walking the days).
  select case when p_to > p_from then (
    ( ((p_to   at time zone 'Asia/Kolkata')::date - date '1970-01-05')::bigint / 7 * 162000
    + least(((p_to   at time zone 'Asia/Kolkata')::date - date '1970-01-05') % 7, 5) * 32400
    + case when ((p_to   at time zone 'Asia/Kolkata')::date - date '1970-01-05') % 7 < 5 then
          least(greatest(extract(epoch from (p_to   at time zone 'Asia/Kolkata')::time) - 32400, 0), 14400)
        + least(greatest(extract(epoch from (p_to   at time zone 'Asia/Kolkata')::time) - 49500, 0), 18000) else 0 end)
  - ( ((p_from at time zone 'Asia/Kolkata')::date - date '1970-01-05')::bigint / 7 * 162000
    + least(((p_from at time zone 'Asia/Kolkata')::date - date '1970-01-05') % 7, 5) * 32400
    + case when ((p_from at time zone 'Asia/Kolkata')::date - date '1970-01-05') % 7 < 5 then
          least(greatest(extract(epoch from (p_from at time zone 'Asia/Kolkata')::time) - 32400, 0), 14400)
        + least(greatest(extract(epoch from (p_from at time zone 'Asia/Kolkata')::time) - 49500, 0), 18000) else 0 end)
  )::bigint else 0 end
$$;

create or replace function task_apply_status(
  p_task uuid, p_to text, p_actor uuid, p_kind text, p_note text default null, p_completed_at timestamptz default null
)
returns tasks
language plpgsql
set search_path = public
as $$
declare
  t tasks;
  n timestamptz := now();
  old_status text;
  active bigint;
  started timestamptz;
  completed timestamptz;
  approved timestamptz;
  approver uuid;
begin
  select * into t from tasks where id = p_task for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  old_status := t.status;
  active := t.active_seconds;
  started := t.started_at;
  completed := t.completed_at;
  approved := t.approved_at;
  approver := t.approved_by;

  -- An approval applies THE request on the row, under the lock: if it was
  -- withdrawn, superseded or already decided, this call is stale.
  if p_kind = 'approve' and t.requested_status is distinct from p_to then
    raise exception 'request changed' using errcode = 'P0003';
  end if;
  if p_kind = 'approve' and p_completed_at is null then
    p_completed_at := t.requested_at;
  end if;
  -- (026) A plain change to the status it already has is a double submit:
  -- refuse it so it never logs or notifies twice (the route answers "Already …").
  if p_kind = 'change' and p_to = old_status and t.requested_status is null then
    raise exception 'no change' using errcode = 'P0004';
  end if;

  if p_to <> old_status then
    -- Leaving in_progress: bank the WORKING time of the stint that just ended.
    -- (026) An approval ends it when the member asked, not when the admin clicked:
    -- waiting for review is not time spent working.
    if old_status = 'in_progress' then
      active := active + work_seconds(t.status_since,
        case when p_kind = 'approve' and t.requested_at is not null then greatest(t.status_since, t.requested_at) else n end);
    end if;
    if p_to = 'in_progress' and started is null then
      started := n;
    end if;
    if p_to = 'done' then
      completed := coalesce(p_completed_at, n);
      approved := n;
      approver := p_actor;
    elsif old_status = 'done' then
      -- Reopened: the completion no longer stands.
      completed := null;
      approved := null;
      approver := null;
    end if;
  end if;

  update tasks set
    status = p_to,
    status_since = case when p_to <> old_status then n else status_since end,
    active_seconds = active,
    started_at = started,
    completed_at = completed,
    approved_at = approved,
    approved_by = approver,
    requested_status = null, requested_by = null, requested_at = null, request_note = null
  where id = p_task
  returning * into t;

  insert into task_status_log (task_id, kind, from_status, to_status, actor_id, note)
  values (p_task, p_kind, old_status, p_to, p_actor, p_note);
  return t;
end;
$$;

-- A member asks for a status change that needs an admin's approval.
create or replace function task_request_status(p_task uuid, p_to text, p_actor uuid, p_note text default null)
returns tasks
language plpgsql
set search_path = public
as $$
declare t tasks; cur text;
begin
  select requested_status into cur from tasks where id = p_task for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  -- (023) The same request twice (a second tab, a retry) is one request.
  if cur = p_to then
    raise exception 'already requested' using errcode = 'P0005';
  end if;
  update tasks set
    requested_status = p_to, requested_by = p_actor, requested_at = now(), request_note = p_note
  where id = p_task
  returning * into t;
  insert into task_status_log (task_id, kind, from_status, to_status, actor_id, note)
  values (p_task, 'request', t.status, p_to, p_actor, p_note);
  return t;
end;
$$;

-- Admin rejects (kind='reject') or the requester withdraws (kind='withdraw').
create or replace function task_clear_request(p_task uuid, p_actor uuid, p_kind text, p_note text default null)
returns tasks
language plpgsql
set search_path = public
as $$
declare t tasks; req text;
begin
  select requested_status into req from tasks where id = p_task for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  -- (023) Nothing pending any more: it was approved, withdrawn or rejected a moment ago.
  if req is null then
    raise exception 'no pending request' using errcode = 'P0003';
  end if;
  update tasks set
    requested_status = null, requested_by = null, requested_at = null, request_note = null
  where id = p_task
  returning * into t;
  insert into task_status_log (task_id, kind, from_status, to_status, actor_id, note)
  values (p_task, p_kind, t.status, req, p_actor, p_note);
  return t;
end;
$$;

-- =====================================================================
-- AGGREGATES — each screen is ONE round trip returning a small JSON blob.
-- =====================================================================

-- Start of the current IST week (Monday 00:00 IST) as an absolute instant.
create or replace function ist_week_start()
returns timestamptz
language sql
stable
parallel safe
as $$
  select (date_trunc('week', now() at time zone 'Asia/Kolkata')) at time zone 'Asia/Kolkata';
$$;

create or replace function ist_today()
returns date
language sql
stable
parallel safe
as $$
  select (now() at time zone 'Asia/Kolkata')::date;
$$;

-- urgent → 0 … low → 3, so every list can sort by priority the same way.
create or replace function priority_rank(p text)
returns int
language sql
immutable
parallel safe
as $$
  select case p when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end;
$$;

-- Dashboard: my work + team pulse (+ the approval queue for admins).
create or replace function dashboard_pack(p_user uuid, p_admin boolean)
returns jsonb
language sql
stable
set search_path = public
as $$
  -- What this caller may see: everything for admins, their apps for members.
  with va as materialized (select case when p_admin then '{}'::uuid[] else visible_app_ids(p_user) end as ids),
  clk as materialized (select ist_today() as d, ist_week_start() as wk),
  vis as materialized (
    select t.id, t.number, t.status, t.priority, t.due_date, t.completed_at, t.requested_status, t.updated_at
    from tasks t, va where p_admin or task_row_visible(t, p_user, va.ids)
  ),
  mine as materialized (
    select v.* from vis v
    where exists (select 1 from task_assignees ta where ta.task_id = v.id and ta.user_id = p_user)
  ),
  my_counts as (
    select count(*) filter (where m.status not in ('done','cancelled')) as open_n,
           count(*) filter (where m.status = 'in_progress') as in_progress_n,
           count(*) filter (where m.status not in ('done','cancelled') and m.due_date >= clk.d and m.due_date < clk.d + 7) as due_week_n,
           count(*) filter (where m.status not in ('done','cancelled') and m.due_date < clk.d) as overdue_n,
           count(*) filter (where m.requested_status is not null) as awaiting_n,
           count(*) filter (where m.completed_at >= clk.wk) as done_week_n
    from mine m, clk
  ),
  team_counts as (
    select count(*) filter (where v.status not in ('done','cancelled')) as open_n,
           count(*) filter (where v.status = 'in_progress') as in_progress_n,
           count(*) filter (where v.status = 'on_hold') as on_hold_n,
           count(*) filter (where v.status not in ('done','cancelled') and v.due_date < clk.d) as overdue_n,
           count(*) filter (where v.completed_at >= clk.wk) as done_week_n
    from vis v, clk
  )
  select jsonb_build_object(
    'counts', (select jsonb_build_object(
      'my_open',        mc.open_n,
      'my_in_progress', mc.in_progress_n,
      'my_due_week',    mc.due_week_n,
      'my_overdue',     mc.overdue_n,
      'my_awaiting',    mc.awaiting_n,
      'my_done_week',   mc.done_week_n,
      'team_open',      tc.open_n,
      'team_in_progress', tc.in_progress_n,
      'team_on_hold',   tc.on_hold_n,
      'team_overdue',   tc.overdue_n,
      'team_done_week', tc.done_week_n,
      'approvals',      case when p_admin then (select count(*) from tasks where requested_status is not null) else 0 end
    ) from my_counts mc, team_counts tc),
    'my_tasks', coalesce((
      select jsonb_agg(task_card(t) order by priority_rank(t.priority), t.due_date nulls last, t.updated_at desc)
      from tasks t
      where t.id in (select m.id from mine m
                     where m.status not in ('done','cancelled')
                     order by priority_rank(m.priority), m.due_date nulls last, m.updated_at desc
                     limit 60)
    ), '[]'::jsonb),
    'approvals', case when p_admin then coalesce((
      select jsonb_agg(task_card(t) order by requested_at)
      from (select * from tasks where requested_status is not null order by requested_at limit 30) t
    ), '[]'::jsonb) else '[]'::jsonb end,
    'due_soon', coalesce((
      select jsonb_agg(task_card(t) order by t.due_date, t.number)
      from tasks t
      where t.id in (select v.id from vis v, clk
                     where v.status not in ('done','cancelled') and v.due_date is not null and v.due_date < clk.d + 7
                     order by v.due_date, v.number limit 30)
    ), '[]'::jsonb),
    'recent_done', coalesce((
      select jsonb_agg(task_card(t) order by t.completed_at desc)
      from tasks t
      where t.id in (select v.id from vis v, clk
                     where v.status = 'done' and v.completed_at >= clk.wk
                     order by v.completed_at desc limit 15)
    ), '[]'::jsonb),
    'releases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'app', jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url),
        'platform', r.platform, 'version_name', r.version_name, 'status', r.status,
        'planned_date', r.planned_date, 'released_at', r.released_at
      ) order by coalesce(r.planned_date, (r.released_at at time zone 'Asia/Kolkata')::date) nulls last)
      from (select rr.* from releases rr, va
            where (rr.status not in ('released','cancelled','rolled_back')
               or rr.released_at >= now() - interval '14 days')
              and (p_admin or rr.app_id = any(va.ids))
            order by rr.planned_date nulls last limit 12) r
      join apps a on a.id = r.app_id
    ), '[]'::jsonb)
  );
$$;

-- Apps list with live counts, members and the latest/next release per platform.
create or replace function apps_overview()
returns jsonb
language sql
stable
set search_path = public
as $$
  -- (023) Counters in one pass over tasks (GIN-indexable containment, not a scan per app).
  with clk as materialized (select ist_today() as d, ist_week_start() as wk),
  per_app as (
    select x.app_id,
           count(*) filter (where t.status not in ('done','cancelled')) as open_tasks,
           count(*) filter (where t.status = 'in_progress') as in_progress,
           count(*) filter (where t.status not in ('done','cancelled') and t.due_date < clk.d) as overdue,
           count(*) filter (where t.completed_at >= clk.wk) as done_week
    from tasks t cross join lateral unnest(t.app_ids) as x(app_id), clk
    group by x.app_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'name', a.name, 'description', a.description, 'kind', a.kind, 'status', a.status,
    'has_android', a.has_android, 'has_ios', a.has_ios,
    'android_package', a.android_package, 'ios_bundle_id', a.ios_bundle_id, 'appstore_url', a.appstore_url,
    'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url, 'created_at', a.created_at, 'updated_at', a.updated_at,
    'open_tasks',  coalesce(pa.open_tasks, 0),
    'in_progress', coalesce(pa.in_progress, 0),
    'overdue',     coalesce(pa.overdue, 0),
    'done_week',   coalesce(pa.done_week, 0),
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('user', user_brief(u), 'app_role', m.app_role) order by m.app_role, u.first_name)
      from app_members m join users u on u.id = m.user_id where m.app_id = a.id
    ), '[]'::jsonb),
    'latest_android', (select jsonb_build_object('id', r.id, 'version_name', r.version_name, 'released_at', r.released_at)
                         from releases r where r.app_id = a.id and r.platform = 'android' and r.status = 'released'
                        order by r.released_at desc nulls last limit 1),
    'latest_ios',     (select jsonb_build_object('id', r.id, 'version_name', r.version_name, 'released_at', r.released_at)
                         from releases r where r.app_id = a.id and r.platform = 'ios' and r.status = 'released'
                        order by r.released_at desc nulls last limit 1),
    'next_release',   (select jsonb_build_object('id', r.id, 'version_name', r.version_name, 'platform', r.platform,
                                                 'status', r.status, 'planned_date', r.planned_date)
                         from releases r where r.app_id = a.id and r.status not in ('released','cancelled','rolled_back')
                        order by r.planned_date nulls last, r.created_at limit 1)
  ) order by (a.status = 'archived'), a.sort_order, a.name), '[]'::jsonb)
  from apps a left join per_app pa on pa.app_id = a.id;
$$;

-- (014) Hand-arranged order of apps: ids in the order shown; anything not
-- listed keeps its place after them. Admin only (the API checks).
create or replace function apps_reorder(p_ids uuid[])
returns void
language sql
set search_path = public
as $$
  update apps a set sort_order = x.ord
  from unnest(p_ids) with ordinality as x(id, ord)
  where a.id = x.id;
$$;

-- (023) Merge a few preference keys into users.prefs atomically (null removes a key),
-- so two quick changes from the same person compose instead of overwriting each other.
create or replace function prefs_merge(p_user uuid, p_patch jsonb)
returns jsonb
language sql
set search_path = public
as $$
  -- (026) At most 60 keys, checked on the merged row under the update's own lock,
  -- so parallel requests cannot slip past a cap read from a stale copy. Over the
  -- cap: nothing changes and the result is null (the route answers 400).
  update users
     set prefs = m.merged
    from (select (select coalesce(jsonb_object_agg(k, v), '{}'::jsonb)
                    from jsonb_each(coalesce(u.prefs, '{}'::jsonb) || p_patch) as e(k, v)
                   where jsonb_typeof(v) <> 'null') as merged
            from users u where u.id = p_user for update) m
   where users.id = p_user
     and (select count(*) from jsonb_object_keys(m.merged)) <= 60
   returning users.prefs;
$$;

-- (023) A task holds at most 25 attachments, enforced where two uploads at once cannot both slip past.
create or replace function task_attachments_cap()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform 1 from tasks where id = new.task_id for update;
  if (select count(*) from task_attachments where task_id = new.task_id) >= 25 then
    raise exception 'attachment limit' using errcode = 'P0006';
  end if;
  return new;
end;
$$;
drop trigger if exists task_attachments_cap on task_attachments;
create trigger task_attachments_cap before insert on task_attachments for each row execute function task_attachments_cap();

-- (034) A meeting holds at most 25 files, the same way.
create or replace function meeting_attachments_cap()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform 1 from meetings where id = new.meeting_id for update;
  if (select count(*) from meeting_attachments where meeting_id = new.meeting_id) >= 25 then
    raise exception 'attachment limit' using errcode = 'P0006';
  end if;
  return new;
end;
$$;
drop trigger if exists meeting_attachments_cap on meeting_attachments;
create trigger meeting_attachments_cap before insert on meeting_attachments for each row execute function meeting_attachments_cap();

-- (023) Remove a person unless they are the last active admin — one statement under a lock.
create or replace function user_delete_guarded(p_id uuid)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  lock table users in share row exclusive mode;
  if exists (select 1 from users where id = p_id and role = 'admin' and is_active)
     and not exists (select 1 from users where role = 'admin' and is_active and id <> p_id) then
    return false;
  end if;
  delete from users where id = p_id;
  return found;
end;
$$;

-- (023) A short lease for jobs that must not overlap (two instances, a scheduler
-- retry): the first caller within p_ttl_sec gets true, the others false.
create or replace function cron_lease(p_name text, p_ttl_sec int)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into app_settings (key, value) values ('lease:' || p_name, to_jsonb(now()))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where (app_settings.value #>> '{}')::timestamptz < now() - make_interval(secs => p_ttl_sec);
  return found;
end;
$$;

-- (016) Task numbers stay a straight series: once test rows are removed, the
-- next task continues from the highest number in use.
create or replace function task_sequence_reset()
returns bigint
language plpgsql
set search_path = public
as $$
begin
  lock table tasks in exclusive mode;
  return setval('task_number_seq', coalesce((select max(number) from tasks), 1), (select count(*) from tasks) > 0);
end;
$$;

-- (016) Close the gaps: renumber every task 1..n in creation order and
-- rewrite the T-numbers quoted in descriptions, comments, minutes, activity
-- and notifications. Run by hand, once; it returns how many tasks moved.
create or replace function tasks_renumber()
returns int
language plpgsql
set search_path = public
as $$
declare
  r record;
  moved int := 0;
begin
  lock table tasks in exclusive mode;   -- (023) nothing is created or renumbered meanwhile
  create temp table _renum (id uuid primary key, old_n int, new_n int) on commit drop;
  insert into _renum select id, number, row_number() over (order by created_at, number) from tasks;
  -- Only the number changes: no touch/bump triggers, no "recently updated" shuffle.
  alter table tasks disable trigger user;
  update tasks t set number = t.number + 1000000;   -- clear the way (never collides: numbers are far below)
  update tasks t set number = x.new_n from _renum x where x.id = t.id;
  alter table tasks enable trigger user;
  for r in select * from _renum where old_n <> new_n loop
    -- two phases ("T#") so T-44 → T-14 can never be re-mapped by the old T-14's rule
    update tasks set description = regexp_replace(description, '\mT-' || r.old_n || '\M', 'T#' || r.new_n, 'g') where description ~ ('\mT-' || r.old_n || '\M');
    update task_comments set body = regexp_replace(body, '\mT-' || r.old_n || '\M', 'T#' || r.new_n, 'g') where body ~ ('\mT-' || r.old_n || '\M');
    update meeting_notes set body = regexp_replace(body, '\mT-' || r.old_n || '\M', 'T#' || r.new_n, 'g') where body ~ ('\mT-' || r.old_n || '\M');
    update activity_log set summary = regexp_replace(summary, '\mT-' || r.old_n || '\M', 'T#' || r.new_n, 'g') where summary ~ ('\mT-' || r.old_n || '\M');
    update activity_log set metadata = jsonb_set(metadata, '{number}', to_jsonb(r.new_n)) where metadata->>'number' = r.old_n::text;
    update notifications set message = regexp_replace(message, '\mT-' || r.old_n || '\M', 'T#' || r.new_n, 'g') where message ~ ('\mT-' || r.old_n || '\M');
    moved := moved + 1;
  end loop;
  update tasks set description = replace(description, 'T#', 'T-') where description like '%T#%';
  update task_comments set body = replace(body, 'T#', 'T-') where body like '%T#%';
  update meeting_notes set body = replace(body, 'T#', 'T-') where body like '%T#%';
  update activity_log set summary = replace(summary, 'T#', 'T-') where summary like '%T#%';
  update notifications set message = replace(message, 'T#', 'T-') where message like '%T#%';
  perform task_sequence_reset();
  return moved;
end;
$$;

-- Team directory with workload per person.
create or replace function team_overview()
returns jsonb
language sql
stable
set search_path = public
as $$
  with clk as materialized (select ist_today() as d, ist_week_start() as wk),
  load as (
    select ta.user_id,
           count(*) filter (where t.status not in ('done','cancelled')) as open_n,
           count(*) filter (where t.status = 'in_progress') as in_progress_n,
           count(*) filter (where t.status not in ('done','cancelled') and t.due_date < clk.d) as overdue_n,
           count(*) filter (where t.completed_at >= clk.wk) as done_week_n
    from task_assignees ta join tasks t on t.id = ta.task_id, clk
    group by ta.user_id
  )
  select coalesce(jsonb_agg(
    user_brief(u) || jsonb_build_object(
      'role', u.role, 'title', u.title, 'created_at', u.created_at, 'last_login_at', u.last_login_at,
      'must_change_password', u.must_change_password,
      'open',        coalesce(l.open_n, 0),
      'in_progress', coalesce(l.in_progress_n, 0),
      'overdue',     coalesce(l.overdue_n, 0),
      'done_week',   coalesce(l.done_week_n, 0),
      'apps', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url, 'app_role', m.app_role) order by a.sort_order, a.name)
                          from app_members m join apps a on a.id = m.app_id where m.user_id = u.id), '[]'::jsonb)
    ) order by (not u.is_active), u.department, u.first_name, u.email
  ), '[]'::jsonb)
  from users u left join load l on l.user_id = u.id;
$$;

-- The weekly meeting pack: everything the MOM / presentation view shows, in one
-- call. Window = (previous meeting's held_at, this meeting's held_at] — and
-- while the meeting is still OPEN the end of the window is max(held_at, now()),
-- so a meeting created today shows everything up to this minute. For the very
-- first meeting the window is the 7 days before it. "Carried" = how many
-- EARLIER meetings this still-pending task has already been through.
create or replace function meeting_pack(p_meeting uuid, p_user uuid default null)
returns jsonb
language sql
stable
set search_path = public
as $$
  with m as (select * from meetings where id = p_meeting),
  -- (023) p_user null = an admin's full view; otherwise the member's: only the tasks,
  -- releases and apps they may see, no per-person workload, no approvals queue.
  va as (select case when p_user is null then '{}'::uuid[] else visible_app_ids(p_user) end as ids),
  -- The previous meeting of the SAME series (null series = its own series).
  -- Windows tile on CLOSE instants: a meeting's window runs from when the
  -- previous one was closed (its held_at if still open) to its own close
  -- (now, while it is open), so work done during the meeting stays in it.
  prev as (
    select coalesce(mm.finalized_at, mm.held_at) as held_at from meetings mm, m
    where mm.id <> m.id and mm.held_at < m.held_at and mm.series_id = m.series_id
    order by mm.held_at desc limit 1
  ),
  win as (
    select coalesce((select held_at from prev), (select held_at from m) - interval '7 days') as from_at,
           case when (select status from m) = 'finalized' then coalesce((select finalized_at from m), (select held_at from m)) else greatest((select held_at from m), now()) end as to_at,
           (select status from m) as mstatus
  ),
  -- For an OPEN meeting the "as of" instant is NOW (live view); for a finalized
  -- one it is the meeting time, so history never drifts after the fact.
  asof as (select to_at as at, (to_at at time zone 'Asia/Kolkata')::date as today from win),
  -- In scope: app tasks the scope covers, plus any task attached to this
  -- series. General tasks join only by attachment or by being pinned.
  -- (017) An OPEN meeting follows its series' CURRENT scope — an app added to
  -- the series joins the running meeting; a closed one keeps the scope it was
  -- closed with (the API snapshots it on close).
  scope as (
    select sc.app_ids, cardinality(sc.app_ids) = 0 as all_apps, m.series_id
    from m left join meeting_series ms on ms.id = m.series_id,
    lateral (select case when m.status = 'finalized' or ms.id is null then m.app_ids else ms.app_ids end as app_ids) sc
  ),
  pinned as (select task_id from meeting_tasks where meeting_id = p_meeting),
  carried as (
    select t.id,
      (select count(*) from meetings mm, m
         where mm.id <> m.id and mm.held_at < m.held_at and mm.series_id = m.series_id
           and mm.held_at >= t.created_at
           and (t.completed_at is null or t.completed_at > mm.held_at)) as carry
    from tasks t
    where t.status not in ('done','cancelled')   -- only pending rows need a carry count
  ),
  -- Each task is carded ONCE here; the derived sets below are id lists over these rows.
  pending as (
    select t.id, t.number, t.status, t.due_date, t.created_at, t.app_ids, t.assignee_ids,
           task_card(t) as card, c.carry, (t.id in (select task_id from pinned)) as pinned
    from tasks t join carried c on c.id = t.id, win, asof, scope s, va
    where (((t.app_ids <> '{}'::uuid[] and (s.all_apps or t.app_ids && s.app_ids)) or (t.series_id is not null and t.series_id = s.series_id)) or t.id in (select task_id from pinned))
      and t.created_at <= asof.at
      and t.status not in ('done','cancelled')
      and (t.completed_at is null or t.completed_at > asof.at)
      and task_row_visible(t, p_user, va.ids)
  ),
  done as (
    select t.id, t.number, t.completed_at, t.app_ids, t.assignee_ids,
           task_card(t) as card, (t.id in (select task_id from pinned)) as pinned
    from tasks t, win, scope s, va
    where t.status = 'done'
      and ((t.completed_at > win.from_at and t.completed_at <= win.to_at and ((t.app_ids <> '{}'::uuid[] and (s.all_apps or t.app_ids && s.app_ids)) or (t.series_id is not null and t.series_id = s.series_id)))
           or t.id in (select task_id from pinned))
      and task_row_visible(t, p_user, va.ids)
  ),
  cards as (select id, number, card from pending union all select id, number, card from done),
  -- (043) Per-person / per-app figures in one grouped pass. Distinct (task, person) and
  -- (task, app) pairs count exactly what the old `x = any(array)` scans counted.
  person_load as (
    select x.user_id,
           count(*) filter (where x.src = 'd') as done_n,
           count(*) filter (where x.src = 'p') as pending_n,
           count(*) filter (where x.src = 'p' and x.status = 'in_progress') as in_progress_n,
           count(*) filter (where x.src = 'p' and x.carry > 0) as carried_n,
           count(*) filter (where x.src = 'p' and x.due_date < asof.today) as overdue_n
    from (
      select distinct 'd'::text as src, d.id, null::text as status, null::bigint as carry, null::date as due_date, u.user_id
        from done d cross join lateral unnest(d.assignee_ids) as u(user_id)
      union all
      select distinct 'p'::text, p.id, p.status, p.carry, p.due_date, u.user_id
        from pending p cross join lateral unnest(p.assignee_ids) as u(user_id)
    ) x, asof
    where x.user_id is not null
    group by x.user_id
  ),
  app_load as (
    select x.app_id,
           count(*) filter (where x.src = 'd') as done_n,
           count(*) filter (where x.src = 'p') as pending_n,
           count(*) filter (where x.src = 'p' and x.carry > 0) as carried_n
    from (
      select distinct 'd'::text as src, d.id, null::bigint as carry, a.app_id
        from done d cross join lateral unnest(d.app_ids) as a(app_id)
      union all
      select distinct 'p'::text, p.id, p.carry, a.app_id
        from pending p cross join lateral unnest(p.app_ids) as a(app_id)
    ) x
    where x.app_id is not null
    group by x.app_id
  ),
  notes as (
    select n.*, user_brief(cu) as author, (select user_brief(uu) from users uu where uu.id = n.user_id) as about
    from meeting_notes n left join users cu on cu.id = n.created_by, va
    where n.meeting_id = p_meeting
      and (n.task_id is null or exists (select 1 from tasks t where t.id = n.task_id and task_row_visible(t, p_user, va.ids)))
  )
  select jsonb_build_object(
    'meeting', (select jsonb_build_object('id', m.id, 'title', m.title, 'held_at', m.held_at, 'notes', m.notes,
                                          'status', m.status, 'finalized_at', m.finalized_at,
                                          'series_id', m.series_id, 'auto_close', m.auto_close,
                                          -- (028) A member gets only the ids of apps they may see; `scoped` still says
                                          -- whether the meeting is limited to some apps (an empty list means "every app").
                                          'scoped', m.app_ids <> '{}'::uuid[],
                                          'app_ids', case when p_user is null then to_jsonb(m.app_ids)
                                                          else to_jsonb(array(select x from unnest(m.app_ids) as x, va where x = any(va.ids))) end) from m),
    'series', (select jsonb_build_object('id', s.id, 'name', s.name, 'color', s.color, 'auto_close', s.auto_close,
                                         -- (028) Order kept; a member's copy drops apps they may not see (the "Across apps" marker stays).
                                         'app_order', case when p_user is null then to_jsonb(s.app_order)
                                                           else to_jsonb(array(select o.x from unnest(s.app_order) with ordinality as o(x, n), va
                                                                               where o.x = any(va.ids) or not exists (select 1 from apps a where a.id = o.x)
                                                                               order by o.n)) end)
               from meeting_series s, m where s.id = m.series_id),
    'window', (select jsonb_build_object('from', from_at, 'to', to_at) from win),
    'previous_meeting', (select held_at from prev),
    -- (028) A member gets only the pinned tasks they may see.
    'pinned', coalesce((select jsonb_agg(p.task_id) from pinned p join tasks t on t.id = p.task_id, va
                        where task_row_visible(t, p_user, va.ids)), '[]'::jsonb),
    'done', coalesce((
      select jsonb_agg(d.card || jsonb_build_object('pinned', d.pinned) order by d.completed_at desc)
      from done d
    ), '[]'::jsonb),
    'pending', coalesce((
      select jsonb_agg(p.card || jsonb_build_object('carry', p.carry, 'pinned', p.pinned) order by p.pinned desc, p.carry desc, p.due_date nulls last, p.number)
      from pending p
    ), '[]'::jsonb),
    -- Id lists: the screens count them and mark rows by id; the cards sit in `pending`.
    'carried', coalesce((select jsonb_agg(p.id order by p.carry desc, p.due_date nulls last, p.number) from pending p where p.carry > 0), '[]'::jsonb),
    'new', coalesce((select jsonb_agg(p.id order by p.created_at desc) from pending p, win where p.carry = 0 and p.created_at > win.from_at), '[]'::jsonb),
    'overdue', coalesce((select jsonb_agg(p.id order by p.due_date, p.number) from pending p, asof where p.due_date < asof.today), '[]'::jsonb),
    'approvals', case when p_user is null then coalesce((
      select jsonb_agg(task_card(t) order by t.requested_at)
      from tasks t, scope s where t.requested_status is not null and ((t.app_ids <> '{}'::uuid[] and (s.all_apps or t.app_ids && s.app_ids)) or (t.series_id is not null and t.series_id = s.series_id))
    ), '[]'::jsonb) else '[]'::jsonb end,
    'releases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'app', jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url),
        'platform', r.platform, 'version_name', r.version_name, 'build_number', r.build_number,
        'status', r.status, 'planned_date', r.planned_date, 'released_at', r.released_at, 'description', r.description,
        -- The version's tasks: the card already built when the task is on this meeting, built here otherwise.
        'tasks', coalesce((select jsonb_agg(coalesce(c.card, task_card(t)) order by t.number)
                             from tasks t left join cards c on c.id = t.id
                            where exists (select 1 from task_targets tt where tt.task_id = t.id and tt.release_id = r.id)
                              and task_row_visible(t, p_user, va.ids)), '[]'::jsonb)
      ) order by (r.status = 'released'), coalesce(r.planned_date, (r.released_at at time zone 'Asia/Kolkata')::date) nulls last)
      from releases r join apps a on a.id = r.app_id, win, scope s, va
      where (s.all_apps or r.app_id = any(s.app_ids))
        and (p_user is null or r.app_id = any(va.ids))
        and (
          -- (042) shipped: MARKED released inside this meeting's window (exactly one meeting shows it —
          -- the previous meeting's version is not repeated), or the version still carries an OPEN task of
          -- this meeting (partly released: its version stays next to that task until the task is done)
          (r.status = 'released'
             and ((coalesce(r.marked_released_at, r.released_at) > win.from_at
                   and coalesce(r.marked_released_at, r.released_at) <= win.to_at)
                  or exists (select 1 from task_targets tt where tt.release_id = r.id and tt.task_id in (select id from pending))))
          -- (017) under test right now; planned and in-progress versions wait until they reach testing
          or r.status = 'testing'
        )
    ), '[]'::jsonb),
    -- Per-person workload is a lead's view.
    'people', case when p_user is null then coalesce((
      select jsonb_agg(user_brief(u) || jsonb_build_object(
        'done', coalesce(pl.done_n, 0),
        'pending', coalesce(pl.pending_n, 0),
        'in_progress', coalesce(pl.in_progress_n, 0),
        'carried', coalesce(pl.carried_n, 0),
        'overdue', coalesce(pl.overdue_n, 0)
      ) order by u.department, u.first_name, u.email)
      -- (031) The meeting's people, not the whole team: its series' members (038: or a
      -- one-time meeting's own people), plus anyone with a task on this agenda.
      from users u left join person_load pl on pl.user_id = u.id
      where u.is_active and (
        u.id in (select sm.user_id from meeting_series_members sm, m where sm.series_id = m.series_id)
        or u.id in (select mb.user_id from meeting_members mb, m where mb.meeting_id = p_meeting and m.series_id is null)
        or pl.user_id is not null
      )
    ), '[]'::jsonb) else '[]'::jsonb end,
    'apps', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url, 'has_android', a.has_android, 'has_ios', a.has_ios,
        'done', coalesce(al.done_n, 0),
        'pending', coalesce(al.pending_n, 0),
        'carried', coalesce(al.carried_n, 0)
      ) order by a.sort_order, a.name)
      from apps a cross join scope s cross join va left join app_load al on al.app_id = a.id
      where a.status <> 'archived' and (s.all_apps or a.id = any(s.app_ids)) and (p_user is null or a.id = any(va.ids))
    ), '[]'::jsonb),
    'notes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', n.id, 'task_id', n.task_id, 'kind', n.kind, 'body', n.body, 'created_at', n.created_at,
        'link_url', n.link_url, 'link_label', n.link_label,
        'author', n.author, 'about', n.about,
        'task', (select jsonb_build_object('id', t.id, 'number', t.number, 'title', t.title, 'status', t.status) from tasks t where t.id = n.task_id)
      ) order by n.created_at)
      from notes n
    ), '[]'::jsonb)
  );
$$;

-- (023) The task ids on a meeting's agenda (pending + done in its window, pinned ones
-- included) without building a single card — the Tasks screen's "Meeting" filter.
-- (040) The meetings a member may open — those of their series, and the one-time meetings they
-- were added to — worked out IN the database, so the request never carries a growing id list.
-- Returns table rows: the API embeds series / creator / counts on top as for a plain select.
create or replace function member_meetings(p_user uuid)
returns setof meetings
language sql
stable
set search_path = public
as $$
  select m.* from meetings m
  where m.series_id in (select sm.series_id from meeting_series_members sm where sm.user_id = p_user)
     or (m.series_id is null and exists (select 1 from meeting_members mb where mb.meeting_id = m.id and mb.user_id = p_user));
$$;

-- (040) The recordings of those meetings.
create or replace function member_recordings(p_user uuid)
returns setof meeting_recordings
language sql
stable
set search_path = public
as $$
  select r.* from meeting_recordings r join meetings m on m.id = r.meeting_id
  where m.series_id in (select sm.series_id from meeting_series_members sm where sm.user_id = p_user)
     or (m.series_id is null and exists (select 1 from meeting_members mb where mb.meeting_id = m.id and mb.user_id = p_user));
$$;

create or replace function meeting_task_ids(p_meeting uuid)
returns setof uuid
language sql
stable
set search_path = public
as $$
  with m as (select * from meetings where id = p_meeting),
  prev as (
    select coalesce(mm.finalized_at, mm.held_at) as held_at from meetings mm, m
    where mm.id <> m.id and mm.held_at < m.held_at and mm.series_id = m.series_id
    order by mm.held_at desc limit 1
  ),
  win as (
    select coalesce((select held_at from prev), (select held_at from m) - interval '7 days') as from_at,
           case when (select status from m) = 'finalized' then coalesce((select finalized_at from m), (select held_at from m)) else greatest((select held_at from m), now()) end as to_at
  ),
  scope as (
    select sc.app_ids, cardinality(sc.app_ids) = 0 as all_apps, m.series_id
    from m left join meeting_series ms on ms.id = m.series_id,
    lateral (select case when m.status = 'finalized' or ms.id is null then m.app_ids else ms.app_ids end as app_ids) sc
  ),
  pinned as (select task_id from meeting_tasks where meeting_id = p_meeting)
  select t.id from tasks t, win, scope s
  where (((t.app_ids <> '{}'::uuid[] and (s.all_apps or t.app_ids && s.app_ids)) or (t.series_id is not null and t.series_id = s.series_id)) or t.id in (select task_id from pinned))
    and ((t.status not in ('done','cancelled') and t.created_at <= win.to_at and (t.completed_at is null or t.completed_at > win.to_at))
         or (t.status = 'done' and t.completed_at > win.from_at and t.completed_at <= win.to_at)
         or t.id in (select task_id from pinned)
         or t.requested_status is not null);
$$;

-- Analytics: month-wise throughput, per app and per person, plus the live
-- status mix. p_months = how many months back (incl. the current one).
drop function if exists analytics_pack(int);
drop function if exists analytics_pack(int, uuid);
-- (014) Analytics over an explicit IST date range. Periods are weeks for
-- short ranges and months from ~3 months up. p_user null = whole team.
create or replace function analytics_pack(p_from date, p_to date, p_user uuid default null)
returns jsonb
language sql
stable
set search_path = public
as $$
  with bounds as (
    select p_from as from_d, p_to as to_d,
           (p_from::timestamp at time zone 'Asia/Kolkata') as from_at,
           ((p_to + 1)::timestamp at time zone 'Asia/Kolkata') as to_at,
           case when p_to - p_from >= 84 then 'month' else 'week' end as bucket
  ),
  periods as (
    select case when b.bucket = 'month' then to_char(g, 'YYYY-MM') else to_char(g, 'YYYY-MM-DD') end as key,
           g::date as p_start,
           case when b.bucket = 'month' then (g + interval '1 month')::date else (g + interval '7 days')::date end as p_end
    from bounds b
    cross join lateral generate_series(
      case when b.bucket = 'month' then date_trunc('month', b.from_d::timestamp) else date_trunc('week', b.from_d::timestamp) end,
      b.to_d::timestamp,
      case when b.bucket = 'month' then interval '1 month' else interval '7 days' end
    ) g
  ),
  -- p_user null = the whole team (admins); otherwise only what that member may see.
  va as materialized (select case when p_user is null then '{}'::uuid[] else visible_app_ids(p_user) end as ids),
  clk as materialized (select ist_today() as d),
  vis as (select t.* from tasks t, va where task_row_visible(t, p_user, va.ids)),
  done as (
    select t.*, (t.completed_at at time zone 'Asia/Kolkata')::date as day,
           work_seconds(t.created_at, t.completed_at) / 3600.0 as lead_h,
           (t.due_date is not null) as has_due,
           (t.due_date is not null and (t.completed_at at time zone 'Asia/Kolkata')::date <= t.due_date) as on_time
    from vis t, bounds b
    where t.status = 'done' and t.completed_at is not null and t.completed_at >= b.from_at and t.completed_at < b.to_at
  ),
  created as (
    select t.*, (t.created_at at time zone 'Asia/Kolkata')::date as day
    from vis t, bounds b where t.created_at >= b.from_at and t.created_at < b.to_at
  ),
  openx as (
    select t.*, w.age_s
    from vis t cross join lateral (select work_seconds(t.created_at, now()) as age_s) w
    where t.status not in ('done','cancelled')
  ),
  rel as (
    select r.*, (r.released_at at time zone 'Asia/Kolkata')::date as day
    from releases r, bounds b, va
    where r.status = 'released' and r.released_at >= b.from_at and r.released_at < b.to_at
      and (p_user is null or r.app_id = any(va.ids))
  ),
  -- (027) A member counts only the meetings of the series they take part in.
  held as (
    select m.* from meetings m, bounds b where m.held_at >= b.from_at and m.held_at < b.to_at
      and (p_user is null or m.series_id in (select sm.series_id from meeting_series_members sm where sm.user_id = p_user)
           or m.id in (select mb.meeting_id from meeting_members mb where mb.user_id = p_user and m.series_id is null))
  ),
  -- (043) Per-app and per-person figures, one grouped pass each. Distinct (task, app) and
  -- (task, person) pairs count exactly what the old `x = any(array)` scans counted.
  done_app as (
    select distinct d.id, x.app_id, d.day, d.lead_h, d.has_due, d.on_time
    from done d cross join lateral unnest(d.app_ids) as x(app_id) where x.app_id is not null
  ),
  app_done as (
    select app_id, count(*) as done_n, round(avg(lead_h)::numeric, 1) as avg_lead,
           count(*) filter (where has_due) as with_due_n, count(*) filter (where on_time) as on_time_n
    from done_app group by app_id
  ),
  app_done_periods as (
    select da.app_id, pe.key, count(*) as n
    from done_app da join periods pe on da.day >= pe.p_start and da.day < pe.p_end
    group by da.app_id, pe.key
  ),
  app_created as (
    select x.app_id, count(*) as created_n
    from (select distinct c.id, u.app_id from created c cross join lateral unnest(c.app_ids) as u(app_id)) x
    where x.app_id is not null group by x.app_id
  ),
  app_open as (
    select x.app_id, count(*) as open_n,
           count(*) filter (where x.status = 'in_progress') as in_progress_n,
           count(*) filter (where x.due_date < clk.d) as overdue_n
    from (select distinct o.id, o.status, o.due_date, u.app_id from openx o cross join lateral unnest(o.app_ids) as u(app_id)) x, clk
    where x.app_id is not null group by x.app_id
  ),
  app_rel as (select r.app_id, count(*) as releases_n from rel r group by r.app_id),
  done_person as (
    select distinct d.id, x.user_id, d.day, d.lead_h, d.has_due, d.on_time
    from done d cross join lateral unnest(d.assignee_ids) as x(user_id) where x.user_id is not null
  ),
  person_done as (
    select user_id, count(*) as done_n, round(avg(lead_h)::numeric, 1) as avg_lead,
           count(*) filter (where has_due) as with_due_n, count(*) filter (where on_time) as on_time_n
    from done_person group by user_id
  ),
  person_done_periods as (
    select dp.user_id, pe.key, count(*) as n
    from done_person dp join periods pe on dp.day >= pe.p_start and dp.day < pe.p_end
    group by dp.user_id, pe.key
  ),
  person_created as (
    select c.created_by as user_id, count(*) as created_n from created c where c.created_by is not null group by c.created_by
  ),
  person_open as (
    select x.user_id, count(*) as open_n,
           count(*) filter (where x.status = 'in_progress') as in_progress_n,
           count(*) filter (where x.due_date < clk.d) as overdue_n
    from (select distinct o.id, o.status, o.due_date, u.user_id from openx o cross join lateral unnest(o.assignee_ids) as u(user_id)) x, clk
    where x.user_id is not null group by x.user_id
  )
  select jsonb_build_object(
    'range', jsonb_build_object('from', p_from, 'to', p_to, 'bucket', (select bucket from bounds)),
    'periods', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', pe.key, 'start', pe.p_start,
        'done', (select count(*) from done d where d.day >= pe.p_start and d.day < pe.p_end),
        'created', (select count(*) from created c where c.day >= pe.p_start and c.day < pe.p_end),
        'released', (select count(*) from rel r where r.day >= pe.p_start and r.day < pe.p_end),
        'avg_lead_hours', (select round(avg(d.lead_h)::numeric, 1) from done d where d.day >= pe.p_start and d.day < pe.p_end),
        'avg_active_hours', (select round(avg(d.active_seconds) / 3600.0, 1) from done d where d.day >= pe.p_start and d.day < pe.p_end)
      ) order by pe.p_start)
      from periods pe
    ), '[]'::jsonb),
    'by_app', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url,
        'done', coalesce(ad.done_n, 0),
        'created', coalesce(ac.created_n, 0),
        'open', coalesce(ao.open_n, 0),
        'in_progress', coalesce(ao.in_progress_n, 0),
        'overdue', coalesce(ao.overdue_n, 0),
        'avg_lead_hours', ad.avg_lead,
        'with_due', coalesce(ad.with_due_n, 0),
        'on_time', coalesce(ad.on_time_n, 0),
        'releases', coalesce(ar.releases_n, 0),
        'periods', coalesce((select jsonb_object_agg(pe.key, coalesce(adp.n, 0))
                               from periods pe left join app_done_periods adp on adp.app_id = a.id and adp.key = pe.key), '{}'::jsonb)
      ) order by a.sort_order, a.name)
      from apps a cross join va
        left join app_done ad on ad.app_id = a.id
        left join app_created ac on ac.app_id = a.id
        left join app_open ao on ao.app_id = a.id
        left join app_rel ar on ar.app_id = a.id
      where a.status <> 'archived' and (p_user is null or a.id = any(va.ids))
    ), '[]'::jsonb),
    'general', jsonb_build_object(
      'done', (select count(*) from done d where d.app_ids = '{}'::uuid[]),
      'created', (select count(*) from created c where c.app_ids = '{}'::uuid[]),
      'open', (select count(*) from openx t where t.app_ids = '{}'::uuid[]),
      'in_progress', (select count(*) from openx t where t.app_ids = '{}'::uuid[] and t.status = 'in_progress'),
      'overdue', (select count(*) from openx t, clk where t.app_ids = '{}'::uuid[] and t.due_date < clk.d),
      'avg_lead_hours', (select round(avg(d.lead_h)::numeric, 1) from done d where d.app_ids = '{}'::uuid[]),
      'with_due', (select count(*) from done d where d.app_ids = '{}'::uuid[] and d.has_due),
      'on_time', (select count(*) from done d where d.app_ids = '{}'::uuid[] and d.on_time),
      'releases', 0,
      'periods', coalesce((select jsonb_object_agg(pe.key, (select count(*) from done d where d.app_ids = '{}'::uuid[] and d.day >= pe.p_start and d.day < pe.p_end)) from periods pe), '{}'::jsonb)
    ),
    -- (026) Per-person throughput is the team view; a member's pack skips it.
    'by_person', case when p_user is null then coalesce((
      select jsonb_agg(user_brief(u) || jsonb_build_object(
        'done', coalesce(pd.done_n, 0),
        'created', coalesce(pc.created_n, 0),
        'open', coalesce(po.open_n, 0),
        'in_progress', coalesce(po.in_progress_n, 0),
        'overdue', coalesce(po.overdue_n, 0),
        'avg_lead_hours', pd.avg_lead,
        'with_due', coalesce(pd.with_due_n, 0),
        'on_time', coalesce(pd.on_time_n, 0),
        'periods', coalesce((select jsonb_object_agg(pe.key, coalesce(pdp.n, 0))
                               from periods pe left join person_done_periods pdp on pdp.user_id = u.id and pdp.key = pe.key), '{}'::jsonb)
      ) order by u.department, u.first_name, u.email)
      from users u
        left join person_done pd on pd.user_id = u.id
        left join person_created pc on pc.user_id = u.id
        left join person_open po on po.user_id = u.id
      where u.is_active
    ), '[]'::jsonb) end,
    'status_now', coalesce((select jsonb_object_agg(status, c) from (select status, count(*) c from vis group by status) x), '{}'::jsonb),
    'type_mix', coalesce((
      select jsonb_object_agg(k, v) from (
        select type as k, jsonb_build_object('done', (select count(*) from done d where d.type = x.type), 'open', (select count(*) from openx o where o.type = x.type)) as v
        from (select distinct type from vis) x
      ) y
    ), '{}'::jsonb),
    'priority_mix', coalesce((
      select jsonb_object_agg(k, v) from (
        select priority as k, jsonb_build_object('done', (select count(*) from done d where d.priority = x.priority), 'open', (select count(*) from openx o where o.priority = x.priority)) as v
        from (select distinct priority from vis) x
      ) y
    ), '{}'::jsonb),
    'cycle_buckets', jsonb_build_array(
      -- Working time: 1d = 9 working hours, 1w = 5 working days (45 h).
      jsonb_build_object('key', '<1d', 'n', (select count(*) from done where lead_h < 9)),
      jsonb_build_object('key', '1–3d', 'n', (select count(*) from done where lead_h >= 9 and lead_h < 27)),
      jsonb_build_object('key', '3–5d', 'n', (select count(*) from done where lead_h >= 27 and lead_h < 45)),
      jsonb_build_object('key', '1–2w', 'n', (select count(*) from done where lead_h >= 45 and lead_h < 90)),
      jsonb_build_object('key', '2–4w', 'n', (select count(*) from done where lead_h >= 90 and lead_h < 180)),
      jsonb_build_object('key', '>4w', 'n', (select count(*) from done where lead_h >= 180))
    ),
    'aging', jsonb_build_array(
      -- Working weeks of 5 working days (45 working hours = 162000 s).
      jsonb_build_object('key', '<1w', 'n', (select count(*) from openx where age_s < 162000)),
      jsonb_build_object('key', '1–2w', 'n', (select count(*) from openx where age_s >= 162000 and age_s < 324000)),
      jsonb_build_object('key', '2–4w', 'n', (select count(*) from openx where age_s >= 324000 and age_s < 648000)),
      jsonb_build_object('key', '4–8w', 'n', (select count(*) from openx where age_s >= 648000 and age_s < 1296000)),
      jsonb_build_object('key', '>8w', 'n', (select count(*) from openx where age_s >= 1296000))
    ),
    'oldest_open', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'number', t.number, 'title', t.title, 'status', t.status, 'priority', t.priority, 'age_seconds', t.age_s, 'due_date', t.due_date,
        'app', (select jsonb_build_object('id', a.id, 'name', a.name, 'color', a.color, 'icon_url', a.icon_url, 'icon_android_url', a.icon_android_url, 'icon_ios_url', a.icon_ios_url) from apps a where a.id = t.app_ids[1]),
        'assignees', coalesce((select jsonb_agg(user_brief(u) order by u.first_name) from task_assignees ta join users u on u.id = ta.user_id where ta.task_id = t.id), '[]'::jsonb)
      ) order by t.age_s desc, t.number)
      from (select * from openx order by created_at limit 8) t
    ), '[]'::jsonb),
    'releases', jsonb_build_object(
      'released', (select count(*) from rel),
      'android', (select count(*) from rel where platform = 'android'),
      'ios', (select count(*) from rel where platform = 'ios'),
      'with_plan', (select count(*) from rel where planned_date is not null),
      'on_time', (select count(*) from rel where planned_date is not null and day <= planned_date),
      'avg_slip_days', (select round(avg(day - planned_date)::numeric, 1) from rel where planned_date is not null),
      'apps', (select count(distinct app_id) from rel),
      'pipeline', coalesce((select jsonb_object_agg(status, c) from (select r.status, count(*) c from releases r, va where r.status in ('planned','in_progress','testing','submitted') and (p_user is null or r.app_id = any(va.ids)) group by r.status) x), '{}'::jsonb),
      'periods', coalesce((select jsonb_object_agg(pe.key, (select count(*) from rel r where r.day >= pe.p_start and r.day < pe.p_end)) from periods pe), '{}'::jsonb)
    ),
    'meetings', jsonb_build_object(
      'held', (select count(*) from held),
      'notes', (select count(*) from meeting_notes n where n.meeting_id in (select id from held)),
      'decisions', (select count(*) from meeting_notes n where n.kind = 'decision' and n.meeting_id in (select id from held)),
      'actions', (select count(*) from meeting_notes n where n.kind = 'action' and n.meeting_id in (select id from held)),
      'blockers', (select count(*) from meeting_notes n where n.kind = 'blocker' and n.meeting_id in (select id from held))
    ),
    'totals', jsonb_build_object(
      'done', (select count(*) from done),
      'created', (select count(*) from created),
      'cancelled', (select count(*) from vis t, bounds b where t.status = 'cancelled' and t.updated_at >= b.from_at and t.updated_at < b.to_at),
      'open_now', (select count(*) from openx),
      'wip_now', (select count(*) from openx where status in ('in_progress','in_review')),
      'blocked_now', (select count(*) from openx where status = 'on_hold'),
      'overdue_now', (select count(*) from openx, clk where openx.due_date < clk.d),
      'with_due', (select count(*) from done where has_due),
      'on_time', (select count(*) from done where on_time),
      'median_lead_hours', (select round((percentile_cont(0.5) within group (order by lead_h))::numeric, 1) from done),
      'p90_lead_hours', (select round((percentile_cont(0.9) within group (order by lead_h))::numeric, 1) from done),
      'avg_active_hours', (select round(avg(active_seconds) / 3600.0, 1) from done),
      'avg_open_age_seconds', (select round(avg(age_s)) from openx)
    )
  );
$$;

-- =====================================================================
-- (043) Constraints the app already guarantees. Added NOT VALID (new rows are checked at
-- once) and then validated; a legacy row that breaks one leaves it unvalidated with a NOTICE.
-- =====================================================================
do $$
declare c record;
begin
  for c in select * from (values
    ('tasks',               'tasks_active_seconds_chk',        'check (active_seconds >= 0)'),
    ('tasks',               'tasks_estimate_hours_chk',        'check (estimate_hours is null or estimate_hours >= 0)'),
    ('task_attachments',    'task_attachments_size_chk',       'check (size_bytes >= 0)'),
    ('meeting_attachments', 'meeting_attachments_size_chk',    'check (size_bytes >= 0)'),
    ('meeting_recordings',  'meeting_recordings_size_chk',     'check (size_bytes >= 0)'),
    ('meeting_recordings',  'meeting_recordings_duration_chk', 'check (duration_sec is null or duration_sec >= 0)')
  ) as v(tbl, name, def)
  loop
    if not exists (select 1 from pg_constraint where conname = c.name and conrelid = c.tbl::regclass) then
      execute format('alter table %I add constraint %I %s not valid', c.tbl, c.name, c.def);
    end if;
    begin
      execute format('alter table %I validate constraint %I', c.tbl, c.name);
    exception when check_violation then
      raise notice '043: % has rows breaking % — left NOT VALID (new rows are still checked)', c.tbl, c.name;
    end;
  end loop;
end
$$;

-- =====================================================================
-- CHAT (049)
-- =====================================================================
create table if not exists chats (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('dm','group','app')),
  title           text check (title is null or char_length(title) <= 80),
  app_id          uuid unique references apps(id) on delete cascade,
  dm_key          text unique,
  color           text not null default '#57534e',
  created_by      uuid references users(id) on delete set null,
  created_at      timestamptz not null default now(),
  last_seq        bigint not null default 0,
  last_message_at timestamptz,
  archived_at     timestamptz,
  constraint chats_shape_chk check (
    (kind = 'dm') = (dm_key is not null) and (kind = 'app') = (app_id is not null) and (kind <> 'group' or title is not null)
  )
);

create table if not exists chat_members (
  chat_id       uuid not null references chats(id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  role          text not null default 'member' check (role in ('owner','admin','member')),
  joined_at     timestamptz not null default now(),
  last_read_seq bigint not null default 0,
  notify        text not null default 'all' check (notify in ('all','mentions','none')),
  muted_until   timestamptz,
  pinned_at     timestamptz,
  hidden_at     timestamptz,
  primary key (chat_id, user_id)
);
create index if not exists chat_members_user_idx on chat_members (user_id);

create table if not exists chat_messages (
  id            uuid primary key default gen_random_uuid(),
  chat_id       uuid not null references chats(id) on delete cascade,
  seq           bigint not null,
  sender_id     uuid references users(id) on delete set null,
  kind          text not null default 'text' check (kind in ('text','system')),
  body          text not null default '' check (char_length(body) <= 4000),
  parent_id     uuid references chat_messages(id) on delete cascade,
  reply_count   int not null default 0,
  last_reply_at timestamptz,
  mentions      uuid[] not null default '{}',
  task_numbers  int[] not null default '{}',
  client_id     uuid,
  edited_at     timestamptz,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (chat_id, seq)
);
-- 066: a post from the panel (weekly digest, "is live") counts as unread like a person's message.
alter table chat_messages add column if not exists post boolean not null default false;
create unique index if not exists chat_messages_client_idx on chat_messages (sender_id, client_id) where client_id is not null;
create index if not exists chat_messages_parent_idx on chat_messages (parent_id, seq) where parent_id is not null;
create index if not exists chat_messages_created_idx on chat_messages (created_at);

create table if not exists chat_attachments (
  id            uuid primary key default gen_random_uuid(),
  chat_id       uuid not null references chats(id) on delete cascade,
  message_id    uuid references chat_messages(id) on delete cascade,
  uploaded_by   uuid references users(id) on delete set null,
  file_name     text not null,
  mime          text not null,
  size_bytes    bigint not null,
  width         int,
  height        int,
  drive_file_id text,
  preview_file_id text,
  created_at    timestamptz not null default now()
);
alter table chat_attachments add column if not exists preview_file_id text;
create index if not exists chat_attachments_message_idx on chat_attachments (message_id);
create index if not exists chat_attachments_chat_idx on chat_attachments (chat_id, created_at);

create table if not exists chat_reactions (
  message_id uuid not null references chat_messages(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  emoji      text not null check (char_length(emoji) <= 16),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table if not exists chat_viewing (
  user_id uuid not null references users(id) on delete cascade,
  chat_id uuid not null references chats(id) on delete cascade,
  until   timestamptz not null,
  primary key (user_id, chat_id)
);

alter table chats            enable row level security;
alter table chat_members     enable row level security;
alter table chat_messages    enable row level security;
alter table chat_attachments enable row level security;
alter table chat_reactions   enable row level security;
alter table chat_viewing     enable row level security;

-- A person's name as the chat shows it ("Yash Parmar", or the email's name part).
create or replace function chat_user_name(p_user uuid) returns text language sql stable as $$
  select coalesce(nullif(trim(concat_ws(' ', first_name, last_name)), ''), split_part(email, '@', 1), 'Someone')
  from users where id = p_user
$$;

-- One message as the app reads it: files and reactions inside; a deleted message keeps no text or files.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb)
  )
$$;

-- A line the chat itself writes ("Riya added Yash"): numbered like any message.
create or replace function chat_system(p_chat uuid, p_body text) returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body) values (p_chat, v_seq, 'system', left(p_body, 4000));
end $$;

-- Send: the next number, the message, its files, the thread count — all at once. The same client_id again
-- (a retry after a lost answer) returns the stored message instead of a second one.
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[])
returns jsonb language plpgsql as $$
declare v_seq bigint; v_msg chat_messages;
begin
  if p_client is not null then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    if found then return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true); end if;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and user_id = p_sender) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = p_chat and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text') then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, mentions, task_numbers, client_id)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client)
    returning * into v_msg;
  exception when unique_violation then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true);
  end;
  if coalesce(array_length(p_files, 1), 0) > 0 then
    update chat_attachments set message_id = v_msg.id
    where id = any(p_files) and chat_id = p_chat and uploaded_by = p_sender and message_id is null;
  end if;
  if p_parent is not null then
    update chat_messages set reply_count = reply_count + 1, last_reply_at = now() where id = p_parent;
  end if;
  update chat_members set last_read_seq = greatest(last_read_seq, v_seq) where chat_id = p_chat and user_id = p_sender;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

-- A page of a chat's messages (top level; replies live in their thread), oldest first.
create or replace function chat_messages_page(p_chat uuid, p_before bigint, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  with picked as (
    select m.* from chat_messages m
    where m.chat_id = p_chat and m.parent_id is null
      and (p_before is null or m.seq < p_before)
      and (p_after is null or m.seq > p_after)
    order by case when p_after is null then -m.seq else m.seq end
    limit least(greatest(coalesce(p_limit, 50), 1), 200) + 1
  ), page as (
    select * from picked order by case when p_after is null then -seq else seq end limit least(greatest(coalesce(p_limit, 50), 1), 200)
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(chat_msg_json(p) order by p.seq) from page p), '[]'::jsonb),
    'has_more', (select count(*) from picked) > least(greatest(coalesce(p_limit, 50), 1), 200),
    'last_seq', (select last_seq from chats where id = p_chat)
  )
$$;

-- Every chat of a person, with the last message, unread count (others' messages, at most 99) and an
-- unread-mention flag. Pinned first, then the newest.
create or replace function chat_list(p_user uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.pinned_at desc nulls last, x.sort_at desc), '[]'::jsonb) from (
    select c.id, c.kind, c.app_id,
      case when c.kind = 'app' then a.name else c.title end as title,
      coalesce(a.color, c.color) as color, a.icon_url,
      c.last_seq, c.last_message_at, coalesce(c.last_message_at, c.created_at) as sort_at, c.archived_at,
      m.role, m.last_read_seq, m.notify, m.muted_until, m.pinned_at,
      (select count(*) from (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and u.parent_id is null
        and u.sender_id is distinct from p_user and u.deleted_at is null limit 99) z) as unread,
      exists (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and p_user = any(u.mentions) and u.deleted_at is null) as mentioned,
      (select count(*) from chat_members cm where cm.chat_id = c.id) as member_count,
      case when c.kind = 'dm' then (
        select jsonb_build_object('id', uu.id, 'first_name', uu.first_name, 'last_name', uu.last_name, 'color', uu.color, 'is_active', uu.is_active, 'title', uu.title)
        from chat_members o join users uu on uu.id = o.user_id
        where o.chat_id = c.id order by (o.user_id = p_user), o.joined_at limit 1) end as other,
      (select jsonb_build_object('body', left(lm.body, 160), 'sender_id', lm.sender_id, 'kind', lm.kind, 'deleted', lm.deleted_at is not null,
          'files', (select count(*) from chat_attachments fa where fa.message_id = lm.id), 'created_at', lm.created_at)
        from chat_messages lm where lm.chat_id = c.id and lm.parent_id is null order by lm.seq desc limit 1) as last_message
    from chat_members m
    join chats c on c.id = m.chat_id
    left join apps a on a.id = c.app_id
    where m.user_id = p_user and m.hidden_at is null
  ) x
$$;

-- Read up to here (only ever forward, never past the newest message).
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language sql as $$
  update chat_members set last_read_seq = greatest(last_read_seq, least(p_seq, (select last_seq from chats where id = p_chat)))
  where chat_id = p_chat and user_id = p_user
  returning last_read_seq
$$;

-- The chat of two people, made once (two people starting it at the same moment get the same one).
create or replace function chat_open_dm(p_a uuid, p_b uuid) returns uuid language plpgsql as $$
declare k text := least(p_a::text, p_b::text) || ':' || greatest(p_a::text, p_b::text); v uuid;
begin
  select id into v from chats where dm_key = k;
  if v is null then
    insert into chats (kind, dm_key, created_by) values ('dm', k, p_a) on conflict (dm_key) do nothing returning id into v;
    if v is null then select id into v from chats where dm_key = k; end if;
  end if;
  insert into chat_members (chat_id, user_id) select v, x from (select distinct unnest(array[p_a, p_b]) as x) s on conflict do nothing;
  update chat_members set hidden_at = null where chat_id = v and user_id = p_a;
  return v;
end $$;

-- A new group: the creator owns it; only active people are added (at most 200).
create or replace function chat_create_group(p_by uuid, p_title text, p_members uuid[], p_color text) returns uuid language plpgsql as $$
declare v uuid; v_names text;
begin
  insert into chats (kind, title, color, created_by) values ('group', left(trim(p_title), 80), coalesce(p_color, '#57534e'), p_by) returning id into v;
  insert into chat_members (chat_id, user_id, role) values (v, p_by, 'owner');
  insert into chat_members (chat_id, user_id)
  select v, u.id from users u where u.id = any(p_members) and u.id <> p_by and u.is_active limit 199
  on conflict do nothing;
  perform chat_system(v, chat_user_name(p_by) || ' created the group');
  return v;
end $$;

-- Add people to a group; returns who was really added.
create or replace function chat_add_members(p_chat uuid, p_by uuid, p_users uuid[]) returns uuid[] language plpgsql as $$
declare v_added uuid[];
begin
  with ins as (
    insert into chat_members (chat_id, user_id)
    select p_chat, u.id from users u
    where u.id = any(p_users) and u.is_active
      and (select count(*) from chat_members where chat_id = p_chat) < 200
    on conflict do nothing returning user_id
  ) select coalesce(array_agg(user_id), '{}') into v_added from ins;
  if array_length(v_added, 1) > 0 then
    perform chat_system(p_chat, chat_user_name(p_by) || ' added ' || (select string_agg(chat_user_name(x), ', ') from unnest(v_added) x));
  end if;
  return v_added;
end $$;

-- Someone leaves or is removed. The last owner leaving hands the group to the longest member;
-- the last person leaving deletes the group.
create or replace function chat_remove_member(p_chat uuid, p_by uuid, p_user uuid) returns void language plpgsql as $$
begin
  delete from chat_members where chat_id = p_chat and user_id = p_user;
  if not found then return; end if;
  if not exists (select 1 from chat_members where chat_id = p_chat) then
    delete from chats where id = p_chat and kind = 'group';
    return;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and role = 'owner') then
    update chat_members set role = 'owner'
    where (chat_id, user_id) = (select chat_id, user_id from chat_members where chat_id = p_chat order by (role = 'admin') desc, joined_at limit 1);
  end if;
  perform chat_system(p_chat, case when p_by = p_user then chat_user_name(p_user) || ' left'
    else chat_user_name(p_by) || ' removed ' || chat_user_name(p_user) end);
end $$;

-- App groups follow the apps and their members.
create or replace function chat_app_sync() returns trigger language plpgsql as $$
declare v_chat uuid;
begin
  if tg_table_name = 'apps' then
    if tg_op = 'INSERT' then
      insert into chats (kind, app_id, created_by) values ('app', new.id, new.created_by) on conflict (app_id) do nothing;
    elsif new.status is distinct from old.status then
      update chats set archived_at = case when new.status = 'archived' then now() else null end where app_id = new.id;
    end if;
    return new;
  end if;
  -- app_members
  if tg_op = 'INSERT' then
    insert into chats (kind, app_id) values ('app', new.app_id) on conflict (app_id) do nothing;
    select id into v_chat from chats where app_id = new.app_id;
    insert into chat_members (chat_id, user_id) values (v_chat, new.user_id) on conflict do nothing;
    if found then perform chat_system(v_chat, chat_user_name(new.user_id) || ' joined'); end if;
    return new;
  end if;
  select id into v_chat from chats where app_id = old.app_id;
  if v_chat is not null then
    delete from chat_members where chat_id = v_chat and user_id = old.user_id;
    if found then perform chat_system(v_chat, chat_user_name(old.user_id) || ' left'); end if;
  end if;
  return old;
end $$;

drop trigger if exists apps_chat_sync on apps;
create trigger apps_chat_sync after insert or update of status on apps for each row execute function chat_app_sync();
drop trigger if exists app_members_chat_sync on app_members;
create trigger app_members_chat_sync after insert or delete on app_members for each row execute function chat_app_sync();

-- A deactivated person leaves every group (one-to-one chats stay, read-only).
create or replace function chat_user_deactivated() returns trigger language plpgsql as $$
declare r record;
begin
  if old.is_active and not new.is_active then
    for r in select m.chat_id from chat_members m join chats c on c.id = m.chat_id where m.user_id = new.id and c.kind = 'group' loop
      perform chat_remove_member(r.chat_id, new.id, new.id);
    end loop;
  end if;
  return new;
end $$;
drop trigger if exists users_chat_deactivated on users;
create trigger users_chat_deactivated after update of is_active on users for each row execute function chat_user_deactivated();

-- Nightly: messages older than p_days go (files, reactions and replies with them), plus files picked but
-- never sent (a day old). Returns the storage ids to delete. At most p_batch messages per call.
create or replace function chat_trim(p_days int, p_batch int) returns jsonb language plpgsql as $$
declare v_files text[]; v_count int; v_ids uuid[]; v_cut timestamptz := now() - make_interval(days => p_days);
begin
  -- One pick, used for the files and the delete alike. A message is old when it AND every reply to it are.
  select coalesce(array_agg(id), '{}') into v_ids from (
    select m.id from chat_messages m
    where m.created_at < v_cut
      and not exists (select 1 from chat_messages r where r.parent_id = m.id and r.created_at >= v_cut)
    order by m.created_at, m.id limit p_batch
  ) s;
  with gone_files as (
    select unnest(array[a.drive_file_id, a.preview_file_id]) as drive_file_id from chat_attachments a
    where (a.message_id = any(v_ids)
       or a.message_id in (select r.id from chat_messages r where r.parent_id = any(v_ids))
       or (a.message_id is null and a.created_at < now() - interval '1 day'))
  ) select coalesce(array_agg(drive_file_id) filter (where drive_file_id is not null), '{}') into v_files from gone_files;
  delete from chat_attachments where message_id is null and created_at < now() - interval '1 day';
  with del as (delete from chat_messages where id = any(v_ids) returning 1) select count(*) into v_count from del;
  delete from chat_viewing where until < now() - interval '1 hour';
  return jsonb_build_object('deleted', v_count, 'files', to_jsonb(v_files));
end $$;

-- Groups for apps made before chat existed (members without "joined" lines).
insert into chats (kind, app_id, created_by, archived_at)
select 'app', a.id, a.created_by, case when a.status = 'archived' then now() end from apps a
on conflict (app_id) do nothing;
insert into chat_members (chat_id, user_id)
select c.id, m.user_id from app_members m join chats c on c.app_id = m.app_id
on conflict do nothing;

-- Live delivery (Supabase Realtime, private channels): a signed-in person's token opens only their own
-- channel "user:<id>" and the shared online-status channel. Skipped where Realtime isn't installed.
-- (073) Only people of THIS panel: a token names someone in users who is active. The project's own sign-up
-- (Supabase Auth) also issues "authenticated" tokens, and those people are nobody here.
create or replace function ft_live_person() returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
  return exists (select 1 from public.users u where u.id::text = (auth.jwt() ->> 'sub') and u.is_active);
end $$;
do $$ begin
  if exists (select 1 from information_schema.tables where table_schema = 'realtime' and table_name = 'messages') then
    execute 'drop policy if exists ft_chat_read on realtime.messages';
    execute $p$create policy ft_chat_read on realtime.messages for select to authenticated
      using ((realtime.topic() = 'user:' || (auth.jwt() ->> 'sub') or realtime.topic() = 'presence:team') and public.ft_live_person())$p$;
    execute 'drop policy if exists ft_chat_presence on realtime.messages';
    execute $p$create policy ft_chat_presence on realtime.messages for insert to authenticated
      with check (realtime.topic() = 'presence:team' and extension = 'presence' and public.ft_live_person())$p$;
  end if;
end $$;

-- Locked down like every table: only the server's role.
revoke all on chats, chat_members, chat_messages, chat_attachments, chat_reactions, chat_viewing from anon, authenticated;
revoke execute on function chat_user_name(uuid), chat_msg_json(chat_messages), chat_system(uuid, text),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]), chat_messages_page(uuid, bigint, bigint, int),
  chat_list(uuid), chat_mark_read(uuid, uuid, bigint), chat_open_dm(uuid, uuid), chat_create_group(uuid, text, uuid[], text),
  chat_add_members(uuid, uuid, uuid[]), chat_remove_member(uuid, uuid, uuid), chat_trim(int, int) from public, anon, authenticated;
grant execute on function chat_user_name(uuid), chat_msg_json(chat_messages), chat_system(uuid, text),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]), chat_messages_page(uuid, bigint, bigint, int),
  chat_list(uuid), chat_mark_read(uuid, uuid, bigint), chat_open_dm(uuid, uuid), chat_create_group(uuid, text, uuid[], text),
  chat_add_members(uuid, uuid, uuid[]), chat_remove_member(uuid, uuid, uuid), chat_trim(int, int) to service_role;

-- ============================================================
-- CHAT PHASE 2 (050)
-- ============================================================

alter table chat_messages add column if not exists also_in_chat boolean not null default false;
alter table chat_messages add column if not exists pinned_at timestamptz;
alter table chat_messages add column if not exists pinned_by uuid references users(id) on delete set null;
create index if not exists chat_messages_pinned_idx on chat_messages (chat_id) where pinned_at is not null;
alter table users add column if not exists last_seen_at timestamptz;

-- One message as the app reads it. Thread roots carry up to 3 repliers (newest first) for the avatars.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'also_in_chat', m.also_in_chat, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'repliers', case when m.reply_count > 0 then coalesce((
      select jsonb_agg(s.sender_id order by s.last desc) from (
        select r.sender_id, max(r.seq) as last from chat_messages r
        where r.parent_id = m.id and r.sender_id is not null and r.deleted_at is null
        group by r.sender_id order by max(r.seq) desc limit 3) s), '[]'::jsonb) else '[]'::jsonb end,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'pinned_at', m.pinned_at, 'pinned_by', m.pinned_by,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb) end
  )
$$;

-- Send (adds p_also: a thread reply also shown in the chat). The old 8-argument form goes first, so a call
-- by name always finds exactly one function.
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]);
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false)
returns jsonb language plpgsql as $$
declare v_seq bigint; v_msg chat_messages;
begin
  if p_client is not null then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    if found then return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true); end if;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and user_id = p_sender) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = p_chat and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text' and deleted_at is null) then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, also_in_chat, mentions, task_numbers, client_id)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, p_parent is not null and coalesce(p_also, false),
            coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client)
    returning * into v_msg;
  exception when unique_violation then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true);
  end;
  if coalesce(array_length(p_files, 1), 0) > 0 then
    update chat_attachments set message_id = v_msg.id
    where id = any(p_files) and chat_id = p_chat and uploaded_by = p_sender and message_id is null;
  end if;
  if p_parent is not null then
    update chat_messages set reply_count = reply_count + 1, last_reply_at = now() where id = p_parent;
  end if;
  -- A reply only in its thread leaves the chat's read mark alone (the chat may still have unread messages).
  if p_parent is null or v_msg.also_in_chat then
    update chat_members set last_read_seq = greatest(last_read_seq, v_seq) where chat_id = p_chat and user_id = p_sender;
  end if;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

-- The chat's own list: top-level messages and thread replies also sent to the chat.
create or replace function chat_messages_page(p_chat uuid, p_before bigint, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  with picked as (
    select m.* from chat_messages m
    where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat)
      and (p_before is null or m.seq < p_before)
      and (p_after is null or m.seq > p_after)
    order by case when p_after is null then -m.seq else m.seq end
    limit least(greatest(coalesce(p_limit, 50), 1), 200) + 1
  ), page as (
    select * from picked order by case when p_after is null then -seq else seq end limit least(greatest(coalesce(p_limit, 50), 1), 200)
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(chat_msg_json(p) order by p.seq) from page p), '[]'::jsonb),
    'has_more', (select count(*) from picked) > least(greatest(coalesce(p_limit, 50), 1), 200),
    'last_seq', (select last_seq from chats where id = p_chat)
  )
$$;

-- Around one message (search result, pinned message): up to p_half on each side, with "more" flags both ways.
create or replace function chat_messages_around(p_chat uuid, p_seq bigint, p_half int)
returns jsonb language sql stable as $$
  with h as (select least(greatest(coalesce(p_half, 25), 1), 100) as n),
  older as (
    select m.* from chat_messages m where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat) and m.seq < p_seq
    order by m.seq desc limit (select n from h) + 1
  ), newer as (
    select m.* from chat_messages m where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat) and m.seq >= p_seq
    order by m.seq limit (select n from h) + 1
  ), page as (
    (select * from older order by seq desc limit (select n from h))
    union all
    (select * from newer order by seq limit (select n from h))
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(chat_msg_json(p) order by p.seq) from page p), '[]'::jsonb),
    'has_more', (select count(*) from older) > (select n from h),
    'has_newer', (select count(*) from newer) > (select n from h),
    'last_seq', (select last_seq from chats where id = p_chat)
  )
$$;

-- A thread: its root and replies, oldest first (?after for what came since).
create or replace function chat_thread_page(p_chat uuid, p_root uuid, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'root', (select chat_msg_json(r) from chat_messages r where r.id = p_root and r.chat_id = p_chat and r.parent_id is null),
    'replies', coalesce((select jsonb_agg(chat_msg_json(x) order by x.seq) from (
      select m.* from chat_messages m where m.parent_id = p_root and m.chat_id = p_chat and (p_after is null or m.seq > p_after)
      order by m.seq limit least(greatest(coalesce(p_limit, 200), 1), 500)) x), '[]'::jsonb)
  )
$$;

-- Unread counts and the list's last message include thread replies also sent to the chat.
create or replace function chat_list(p_user uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.pinned_at desc nulls last, x.sort_at desc), '[]'::jsonb) from (
    select c.id, c.kind, c.app_id,
      case when c.kind = 'app' then a.name else c.title end as title,
      coalesce(a.color, c.color) as color, a.icon_url,
      c.last_seq, c.last_message_at, coalesce(c.last_message_at, c.created_at) as sort_at, c.archived_at,
      m.role, m.last_read_seq, m.notify, m.muted_until, m.pinned_at,
      (select count(*) from (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and (u.parent_id is null or u.also_in_chat)
        and (u.kind = 'text' or u.post) and u.sender_id is distinct from p_user and u.deleted_at is null limit 99) z) as unread,
      exists (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and p_user = any(u.mentions) and u.deleted_at is null) as mentioned,
      (select count(*) from chat_members cm where cm.chat_id = c.id) as member_count,
      case when c.kind = 'dm' then (
        select jsonb_build_object('id', uu.id, 'first_name', uu.first_name, 'last_name', uu.last_name, 'color', uu.color, 'is_active', uu.is_active, 'title', uu.title, 'last_seen_at', uu.last_seen_at)
        from chat_members o join users uu on uu.id = o.user_id
        where o.chat_id = c.id order by (o.user_id = p_user), o.joined_at limit 1) end as other,
      (select jsonb_build_object('body', left(lm.body, 160), 'sender_id', lm.sender_id, 'kind', lm.kind, 'deleted', lm.deleted_at is not null,
          'files', (select count(*) from chat_attachments fa where fa.message_id = lm.id), 'created_at', lm.created_at)
        from chat_messages lm where lm.chat_id = c.id and (lm.parent_id is null or lm.also_in_chat) order by lm.seq desc limit 1) as last_message
    from chat_members m
    join chats c on c.id = m.chat_id
    left join apps a on a.id = c.app_id
    where m.user_id = p_user and m.hidden_at is null
  ) x
$$;

-- Edit your own message within 24 hours. Raises P0013 (not yours / too old / gone).
create or replace function chat_edit(p_msg uuid, p_user uuid, p_body text, p_mentions uuid[], p_tasks int[])
returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.sender_id is distinct from p_user or v.kind <> 'text' or v.deleted_at is not null then
    raise exception 'You can only edit your own messages' using errcode = 'P0013';
  end if;
  if v.created_at < now() - interval '24 hours' then
    raise exception 'Messages can be edited for 24 hours' using errcode = 'P0013';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if coalesce(trim(p_body), '') = '' and not exists (select 1 from chat_attachments where message_id = v.id) then
    raise exception 'Write a message first' using errcode = 'P0013';
  end if;
  if v.body = coalesce(p_body, '') then return chat_msg_json(v); end if;
  update chat_messages set body = left(coalesce(p_body, ''), 4000), mentions = coalesce(p_mentions, '{}'),
    task_numbers = coalesce(p_tasks, '{}'), edited_at = now()
  where id = v.id returning * into v;
  return chat_msg_json(v);
end $$;

-- Delete your own message: text, files, reactions and pin go; "Message deleted" stays in place (a thread
-- root keeps its replies). Returns the message and the stored files to remove.
create or replace function chat_delete(p_msg uuid, p_user uuid) returns jsonb language plpgsql as $$
declare v chat_messages; v_files text[];
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.sender_id is distinct from p_user or v.kind <> 'text' then
    raise exception 'You can only delete your own messages' using errcode = 'P0013';
  end if;
  if v.deleted_at is not null then return jsonb_build_object('message', chat_msg_json(v), 'files', '[]'::jsonb); end if;
  with gone as (delete from chat_attachments where message_id = v.id returning drive_file_id, preview_file_id)
  select coalesce(array_agg(f) filter (where f is not null), '{}') into v_files from gone, unnest(array[drive_file_id, preview_file_id]) f;
  delete from chat_reactions where message_id = v.id;
  update chat_messages set body = '', mentions = '{}', task_numbers = '{}', deleted_at = now(), pinned_at = null, pinned_by = null
  where id = v.id returning * into v;
  if v.parent_id is not null then
    update chat_messages set reply_count = greatest(reply_count - 1, 0) where id = v.parent_id;
  end if;
  return jsonb_build_object('message', chat_msg_json(v), 'files', to_jsonb(v_files));
end $$;

-- Add or take back one reaction. At most 20 different emoji on a message. P0010 not in the chat.
create or replace function chat_react(p_msg uuid, p_user uuid, p_emoji text) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if exists (select 1 from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji) then
    delete from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji;
  elsif (select count(distinct emoji) from chat_reactions where message_id = p_msg and emoji <> p_emoji) < 20 then
    insert into chat_reactions (message_id, user_id, emoji) values (p_msg, p_user, left(p_emoji, 16)) on conflict do nothing;
  end if;
  return chat_msg_json(v);
end $$;

-- Pin / unpin a message for the whole chat (any member; up to 50 pinned per chat).
create or replace function chat_pin(p_msg uuid, p_user uuid, p_on boolean) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_on and v.pinned_at is null and (select count(*) from chat_messages where chat_id = v.chat_id and pinned_at is not null) >= 50 then
    raise exception 'Up to 50 pinned messages per chat' using errcode = 'P0013';
  end if;
  update chat_messages set pinned_at = case when p_on then coalesce(pinned_at, now()) end, pinned_by = case when p_on then coalesce(pinned_by, p_user) end
  where id = v.id returning * into v;
  return chat_msg_json(v);
end $$;

-- One message by id, as the app reads it (after a change, for the live update).
create or replace function chat_message_get(p_msg uuid) returns jsonb language sql stable as $$
  select chat_msg_json(m) from chat_messages m where m.id = p_msg
$$;

-- Search the person's chats (or one chat): every word must appear (any script — Gujarati too), newest first.
create or replace function chat_search(p_user uuid, p_q text, p_chat uuid, p_limit int) returns jsonb language sql stable as $$
  with words as (
    select replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') as w
    from unnest((regexp_split_to_array(left(trim(coalesce(p_q, '')), 200), '\s+'))[1:6]) w where w <> ''
  ), hits as (
    select m.* from chat_messages m
    join chat_members cm on cm.chat_id = m.chat_id and cm.user_id = p_user
    where (p_chat is null or m.chat_id = p_chat) and m.kind = 'text' and m.deleted_at is null
      and exists (select 1 from words)
      and not exists (select 1 from words where m.body not ilike '%' || words.w || '%')
    order by m.created_at desc
    limit least(greatest(coalesce(p_limit, 30), 1), 50)
  )
  select coalesce(jsonb_agg(chat_msg_json(h) order by h.created_at desc), '[]'::jsonb) from hits h
$$;

revoke execute on function chat_msg_json(chat_messages),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean), chat_messages_page(uuid, bigint, bigint, int),
  chat_messages_around(uuid, bigint, int), chat_thread_page(uuid, uuid, bigint, int), chat_list(uuid),
  chat_edit(uuid, uuid, text, uuid[], int[]), chat_delete(uuid, uuid), chat_react(uuid, uuid, text),
  chat_pin(uuid, uuid, boolean), chat_search(uuid, text, uuid, int), chat_message_get(uuid) from public, anon, authenticated;
grant execute on function chat_msg_json(chat_messages),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean), chat_messages_page(uuid, bigint, bigint, int),
  chat_messages_around(uuid, bigint, int), chat_thread_page(uuid, uuid, bigint, int), chat_list(uuid),
  chat_edit(uuid, uuid, text, uuid[], int[]), chat_delete(uuid, uuid), chat_react(uuid, uuid, text),
  chat_pin(uuid, uuid, boolean), chat_search(uuid, text, uuid, int), chat_message_get(uuid) to service_role;

-- ============================================================================
-- CHAT LIVE SEND (051)
-- ============================================================================
-- chat_send_live = chat_send, then the new message is broadcast from inside the database (Supabase
-- Realtime "broadcast from database", realtime.send) to every member's private channel user:<id> —
-- the same event the server used to send over REST, one network trip earlier. If realtime.send is
-- missing or fails, the send still succeeds and returns live = false: the server broadcasts instead.
-- Re-runnable.

create or replace function chat_send_live(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false)
returns jsonb language plpgsql as $$
declare v_res jsonb; v_event jsonb; v_live boolean := false; r record;
begin
  v_res := chat_send(p_chat, p_sender, p_body, p_parent, p_client, p_mentions, p_tasks, p_files, p_also);
  if coalesce((v_res->>'duplicate')::boolean, false) then
    return v_res || jsonb_build_object('live', false);
  end if;
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    begin
      v_event := jsonb_build_object('type', 'message', 'chat_id', p_chat, 'seq', (v_res->'message'->>'seq')::bigint, 'message', v_res->'message');
      for r in select user_id from chat_members where chat_id = p_chat loop
        execute 'select realtime.send($1, $2, $3, true)' using v_event, 'chat', 'user:' || r.user_id::text;
      end loop;
      v_live := true;
    exception when others then
      v_live := false;
    end;
  end if;
  return v_res || jsonb_build_object('live', v_live);
end $$;

revoke all on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean) from public, anon, authenticated;
grant execute on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean) to service_role;

-- =====================================================================
-- CHAT MEETINGS (052) — "Discuss in chat": one group per meeting
-- =====================================================================
-- "Discuss in chat" on a meeting — one group per meeting, made the first time someone asks.
-- chats.meeting_id ties the group to its meeting (at most one); chat_meeting_group makes it (the meeting's
-- people, the caller as owner) or, when it is already there, adds the caller (back) if they aren't in it.
-- A lock per meeting keeps two people clicking at once from making two groups. Re-runnable.

alter table chats add column if not exists meeting_id uuid references meetings(id) on delete set null;
create unique index if not exists chats_meeting_uidx on chats (meeting_id) where meeting_id is not null;

create or replace function chat_meeting_group(p_meeting uuid, p_by uuid, p_title text, p_members uuid[], p_color text)
returns jsonb language plpgsql as $$
declare v uuid; v_new boolean := false;
begin
  perform pg_advisory_xact_lock(hashtext('chat-meeting:' || p_meeting::text));
  select id into v from chats where meeting_id = p_meeting;
  if v is null then
    v := chat_create_group(p_by, p_title, p_members, p_color);
    update chats set meeting_id = p_meeting where id = v;
    v_new := true;
  else
    insert into chat_members (chat_id, user_id)
    select v, u.id from users u where u.id = p_by and u.is_active and (select count(*) from chat_members where chat_id = v) < 200
    on conflict do nothing;
    if found then perform chat_system(v, chat_user_name(p_by) || ' joined'); end if;
  end if;
  return jsonb_build_object('id', v, 'created', v_new);
end $$;

revoke all on function chat_meeting_group(uuid, uuid, text, uuid[], text) from public, anon, authenticated;
grant execute on function chat_meeting_group(uuid, uuid, text, uuid[], text) to service_role;

-- =====================================================================
-- CHAT SERIES GROUPS (055) — one "Discuss in chat" group per meeting series
-- =====================================================================
-- "Discuss in chat" on a meeting of a SERIES opens ONE group for the whole series (not a new group
-- per date). chats.series_id ties the group to its series (at most one). The first call adopts the newest
-- date-wise group (052) of that series, renamed to the series, so its messages are kept; with none it
-- makes the group (the series' people, the caller as owner). Later calls add the caller if missing.
-- One-time meetings (no series) keep their own group via chat_meeting_group. Re-runnable.

alter table chats add column if not exists series_id uuid references meeting_series(id) on delete set null;
create unique index if not exists chats_series_uidx on chats (series_id) where series_id is not null;

create or replace function chat_series_group(p_series uuid, p_by uuid, p_title text, p_members uuid[], p_color text)
returns jsonb language plpgsql as $$
declare v uuid; v_new boolean := false;
begin
  perform pg_advisory_xact_lock(hashtext('chat-series:' || p_series::text));
  select id into v from chats where series_id = p_series;
  if v is null then
    select c.id into v from chats c join meetings m on m.id = c.meeting_id
    where m.series_id = p_series and c.kind = 'group' order by c.created_at desc limit 1;
    if v is not null then
      update chats set series_id = p_series, title = left(trim(p_title), 80) where id = v;
      perform chat_system(v, 'This is now the group for every ' || left(trim(p_title), 80) || ' meeting');
    else
      v := chat_create_group(p_by, p_title, p_members, p_color);
      update chats set series_id = p_series where id = v;
      v_new := true;
    end if;
  end if;
  if not v_new then
    insert into chat_members (chat_id, user_id)
    select v, u.id from users u where u.id = p_by and u.is_active and (select count(*) from chat_members where chat_id = v) < 200
    on conflict do nothing;
    if found then perform chat_system(v, chat_user_name(p_by) || ' joined'); end if;
  end if;
  return jsonb_build_object('id', v, 'created', v_new);
end $$;

revoke all on function chat_series_group(uuid, uuid, text, uuid[], text) from public, anon, authenticated;
grant execute on function chat_series_group(uuid, uuid, text, uuid[], text) to service_role;

-- 060: the series' group drops a person when they are taken off the series (like app groups follow
-- app_members). Admins stay (they see every meeting anyway). Leaving goes through chat_remove_member (the
-- last owner hands the group on, "X left" shows). Deleting the whole series leaves its group alone.
create or replace function chat_series_member_left() returns trigger language plpgsql as $$
declare v_chat uuid;
begin
  -- The series itself is going (cascade): keep its group as it is.
  if not exists (select 1 from meeting_series where id = old.series_id) then return old; end if;
  if exists (select 1 from users where id = old.user_id and role = 'admin') then return old; end if;
  select id into v_chat from chats where series_id = old.series_id and kind = 'group';
  if v_chat is not null then perform chat_remove_member(v_chat, old.user_id, old.user_id); end if;
  return old;
end $$;

drop trigger if exists meeting_series_members_chat_sync on meeting_series_members;
create trigger meeting_series_members_chat_sync after delete on meeting_series_members
  for each row execute function chat_series_member_left();

revoke all on function chat_series_member_left() from public, anon, authenticated;
grant execute on function chat_series_member_left() to service_role;

-- =====================================================================
-- CHAT READ TIME (053) — "Seen 5 min ago", "Seen by … · when"
-- =====================================================================
-- 053: read receipts with a time. chat_members.last_read_at = when the person last read further in the
-- chat, so "Seen 5 min ago" (one-to-one) and "Seen by … · when" (groups) can be shown. Re-runnable.
alter table chat_members add column if not exists last_read_at timestamptz;

-- Read up to here (only ever forward, never past the newest message); the time moves only when the mark does.
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language sql as $$
  update chat_members
     set last_read_at = case when least(p_seq, (select last_seq from chats where id = p_chat)) > last_read_seq then now() else last_read_at end,
         last_read_seq = greatest(last_read_seq, least(p_seq, (select last_seq from chats where id = p_chat)))
   where chat_id = p_chat and user_id = p_user
  returning last_read_seq
$$;
revoke all on function chat_mark_read(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function chat_mark_read(uuid, uuid, bigint) to service_role;

-- =====================================================================
-- CHAT RECEIPTS + REPLIES (054) — delivered / read times, quoting a message
-- =====================================================================
-- 054: WhatsApp-style receipts and replies. Re-runnable.
--  * chat_members.last_delivered_seq — how far each person's devices have RECEIVED the chat (a device
--    confirms what reaches it); reading implies delivered.
--  * chat_receipts — every forward move of a delivered / read mark, with its time, so "Message info" can say
--    exactly when each person got and read a message (the first mark at or past the message). Trimmed after
--    3 months like the messages themselves.
--  * chat_messages.reply_to — a reply that quotes another message of the chat (any sender, mine too).

alter table chat_members add column if not exists last_delivered_seq bigint not null default 0;
alter table chat_members add column if not exists last_read_at timestamptz;   -- (053), in case 053 was skipped
alter table chat_messages add column if not exists reply_to uuid references chat_messages(id) on delete set null;
-- (064) quotes are cleared on delete: indexed. One attachment row per stored file (a retried upload finish).
create index if not exists chat_messages_reply_to_idx on chat_messages (reply_to) where reply_to is not null;

-- One row per stored file: drop message-less duplicates of a file another row already holds, then the index.
delete from chat_attachments a
where a.message_id is null
  and exists (select 1 from chat_attachments b where b.drive_file_id = a.drive_file_id and b.id <> a.id
              and (b.message_id is not null or b.created_at < a.created_at or (b.created_at = a.created_at and b.id < a.id)));
-- Only when no duplicates are left (two rows of one file that both belong to messages are kept as they
-- are, and the index waits) — so this never stops the rest of the file from applying.
do $$ begin
  if not exists (select 1 from chat_attachments where drive_file_id is not null group by drive_file_id having count(*) > 1) then
    create unique index if not exists chat_attachments_drive_file_uq on chat_attachments (drive_file_id);
  else
    raise notice 'chat_attachments: duplicate files remain, unique index not created';
  end if;
end $$;

create table if not exists chat_receipts (
  chat_id uuid not null references chats(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  kind    text not null check (kind in ('delivered','read')),
  seq     bigint not null,
  at      timestamptz not null default now(),
  primary key (chat_id, user_id, kind, seq)
);
create index if not exists chat_receipts_at_idx on chat_receipts (at);
alter table chat_receipts enable row level security;
revoke all on table chat_receipts from anon, authenticated;
grant all on table chat_receipts to service_role;

-- One message as the app reads it; a reply carries a short preview of the message it quotes.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'also_in_chat', m.also_in_chat, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'repliers', case when m.reply_count > 0 then coalesce((
      select jsonb_agg(s.sender_id order by s.last desc) from (
        select r.sender_id, max(r.seq) as last from chat_messages r
        where r.parent_id = m.id and r.sender_id is not null and r.deleted_at is null
        group by r.sender_id order by max(r.seq) desc limit 3) s), '[]'::jsonb) else '[]'::jsonb end,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'pinned_at', m.pinned_at, 'pinned_by', m.pinned_by,
    'reply_to', case when m.reply_to is null then null else (
      select jsonb_build_object('id', q.id, 'seq', q.seq, 'sender_id', q.sender_id,
        'body', case when q.deleted_at is null then left(q.body, 160) else '' end,
        'deleted', q.deleted_at is not null,
        'files', (select count(*) from chat_attachments a where a.message_id = q.id),
        'mime', (select a.mime from chat_attachments a where a.message_id = q.id order by a.created_at, a.id limit 1))
      from chat_messages q where q.id = m.reply_to) end,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb) end
  )
$$;

-- Send (adds p_reply: the message this one quotes). The older forms go first, so a call by name finds exactly one.
drop function if exists chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean);
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean);
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]);
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false, p_reply uuid default null)
returns jsonb language plpgsql as $$
declare v_seq bigint; v_msg chat_messages; v_reply uuid;
begin
  if p_client is not null then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    if found then return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true); end if;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and user_id = p_sender) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = p_chat and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text' and deleted_at is null) then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  -- A quote must be a message of this chat; anything else is simply dropped.
  if p_reply is not null then
    select id into v_reply from chat_messages where id = p_reply and chat_id = p_chat and kind = 'text';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, also_in_chat, mentions, task_numbers, client_id, reply_to)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, p_parent is not null and coalesce(p_also, false),
            coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client, v_reply)
    returning * into v_msg;
  exception when unique_violation then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true);
  end;
  if coalesce(array_length(p_files, 1), 0) > 0 then
    update chat_attachments set message_id = v_msg.id
    where id = any(p_files) and chat_id = p_chat and uploaded_by = p_sender and message_id is null;
  end if;
  if p_parent is not null then
    update chat_messages set reply_count = reply_count + 1, last_reply_at = now() where id = p_parent;
  end if;
  -- A reply only in its thread leaves the chat's read mark alone (the chat may still have unread messages).
  if p_parent is null or v_msg.also_in_chat then
    update chat_members set last_read_seq = greatest(last_read_seq, v_seq), last_delivered_seq = greatest(last_delivered_seq, v_seq)
    where chat_id = p_chat and user_id = p_sender;
  end if;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

create or replace function chat_send_live(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false, p_reply uuid default null)
returns jsonb language plpgsql as $$
declare v_res jsonb; v_event jsonb; v_live boolean := false; r record;
begin
  v_res := chat_send(p_chat, p_sender, p_body, p_parent, p_client, p_mentions, p_tasks, p_files, p_also, p_reply);
  if coalesce((v_res->>'duplicate')::boolean, false) then
    return v_res || jsonb_build_object('live', false);
  end if;
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    begin
      v_event := jsonb_build_object('type', 'message', 'chat_id', p_chat, 'seq', (v_res->'message'->>'seq')::bigint, 'message', v_res->'message');
      for r in select m.user_id from chat_members m join users u on u.id = m.user_id and u.is_active where m.chat_id = p_chat loop
        execute 'select realtime.send($1, $2, $3, true)' using v_event, 'chat', 'user:' || r.user_id::text;
      end loop;
      v_live := true;
    exception when others then
      v_live := false;
    end;
  end if;
  return v_res || jsonb_build_object('live', v_live);
end $$;

-- Read up to here (only forward, never past the newest message). Reading is also receiving; each move is kept with its time.
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language plpgsql as $$
declare v_old bigint; v_old_d bigint; v_new bigint;
begin
  select m.last_read_seq, m.last_delivered_seq, least(p_seq, c.last_seq) into v_old, v_old_d, v_new
  from chat_members m join chats c on c.id = m.chat_id where m.chat_id = p_chat and m.user_id = p_user
  for update of m;
  if not found then return null; end if;
  if v_new > v_old then
    update chat_members set last_read_seq = v_new, last_read_at = now(), last_delivered_seq = greatest(last_delivered_seq, v_new)
    where chat_id = p_chat and user_id = p_user and last_read_seq < v_new;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'read', v_new) on conflict do nothing;
    if v_new > v_old_d then
      insert into chat_receipts (chat_id, user_id, kind, seq) values (p_chat, p_user, 'delivered', v_new) on conflict do nothing;
    end if;
    return v_new;
  end if;
  return v_old;
end $$;

-- A person's devices received these chats up to these numbers. Only forward, only chats they are in.
-- Returns the moves made, with the people whose messages just reached them (they get the double tick).
create or replace function chat_mark_delivered(p_user uuid, p_chats uuid[], p_seqs bigint[]) returns jsonb language plpgsql as $$
declare v_out jsonb := '[]'::jsonb; r record; v_senders uuid[];
begin
  for r in
    select m.chat_id, m.last_delivered_seq as old, least(x.seq, c.last_seq) as new
    from unnest(p_chats, p_seqs) as x(chat_id, seq)
    join chat_members m on m.chat_id = x.chat_id and m.user_id = p_user
    join chats c on c.id = m.chat_id
    where least(x.seq, c.last_seq) > m.last_delivered_seq
    order by m.chat_id -- one lock order for every caller: two tabs sending the same chats never deadlock
    for update of m
  loop
    update chat_members set last_delivered_seq = r.new where chat_id = r.chat_id and user_id = p_user and last_delivered_seq < r.new;
    if not found then continue; end if;
    insert into chat_receipts (chat_id, user_id, kind, seq) values (r.chat_id, p_user, 'delivered', r.new) on conflict do nothing;
    select coalesce(array_agg(distinct sender_id), '{}') into v_senders from chat_messages
    where chat_id = r.chat_id and seq > r.old and seq <= r.new and sender_id is not null and sender_id <> p_user;
    v_out := v_out || jsonb_build_object('chat_id', r.chat_id, 'seq', r.new, 'senders', to_jsonb(v_senders));
  end loop;
  return v_out;
end $$;

-- "Message info": for each other member, whether and when the message reached them and was read
-- (the first mark at or past it). Marks older than 054 have no time: delivered / read without "at".
create or replace function chat_message_receipts(p_msg uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', mb.user_id,
    'delivered', mb.last_delivered_seq >= msg.seq or mb.last_read_seq >= msg.seq,
    'read', mb.last_read_seq >= msg.seq,
    'delivered_at', (select min(r.at) from chat_receipts r where r.chat_id = msg.chat_id and r.user_id = mb.user_id and r.seq >= msg.seq),
    'read_at', (select min(r.at) from chat_receipts r where r.chat_id = msg.chat_id and r.user_id = mb.user_id and r.kind = 'read' and r.seq >= msg.seq)
  ) order by mb.joined_at), '[]'::jsonb)
  from chat_messages msg join chat_members mb on mb.chat_id = msg.chat_id and mb.user_id is distinct from msg.sender_id
  where msg.id = p_msg
$$;

revoke all on function chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) from public, anon, authenticated;
revoke all on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) from public, anon, authenticated;
revoke all on function chat_mark_read(uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function chat_mark_delivered(uuid, uuid[], bigint[]) from public, anon, authenticated;
revoke all on function chat_message_receipts(uuid) from public, anon, authenticated;
grant execute on function chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) to service_role;
grant execute on function chat_send_live(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean, uuid) to service_role;
grant execute on function chat_mark_read(uuid, uuid, bigint) to service_role;
grant execute on function chat_mark_delivered(uuid, uuid[], bigint[]) to service_role;
grant execute on function chat_message_receipts(uuid) to service_role;

-- =====================================================================
-- MY DAY + QUIET TASK CHECK-INS (056)
-- =====================================================================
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

-- =====================================================================
-- STORE RELEASE NOTES + WEEKLY APP DIGEST (058)
-- =====================================================================
-- 058: store "What's new" notes per release, and the weekly per-app digest guard.
--
-- releases.store_notes: short, store-ready bullet notes written from the version's done tasks
-- (Gemini, or a plain list of task titles as a fallback). Generated once, then editable; included
-- under the "is live" announcement in the app's group chat. Separate from `description` (the
-- team's own "Release notes" field) and `notes` (internal notes).
--
-- app_digest_claim(week): the Friday digest posts in every app group once per ISO week. The claim
-- is one atomic upsert on app_settings ('app_digest_week' = '2026-W50'); two overlapping cron
-- runs cannot both win. Re-runnable.

alter table releases add column if not exists store_notes    text;
alter table releases add column if not exists store_notes_at timestamptz;
alter table releases add column if not exists store_notes_by uuid references users(id) on delete set null;
-- (062) Release emails: per-app list + switch; per version sent once (claim, tries, error for the cron retry).
--   Per app: who gets the email (plain addresses) and whether it is sent at all.
alter table apps add column if not exists release_mail_to text[] not null default '{}';
alter table apps add column if not exists release_mail_on boolean not null default true;

--   Per version: sent once. mail_claim stops two instances sending the same email; tries/error for the retry in the cron.
alter table releases add column if not exists mail_sent_at timestamptz;
alter table releases add column if not exists mail_sent_to int;
alter table releases add column if not exists mail_tries smallint not null default 0;
alter table releases add column if not exists mail_error text;
alter table releases add column if not exists mail_claim timestamptz;

--   The cron's retry looks only at released versions whose email hasn't gone yet.
create index if not exists releases_mail_pending_idx on releases (marked_released_at) where status = 'released' and mail_sent_at is null;
-- (063) The version's "What's new" was written by the AI and nobody edited it since ("AI summary" tag).
alter table releases add column if not exists store_notes_ai boolean not null default false;

create or replace function app_digest_claim(p_week text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into app_settings (key, value) values ('app_digest_week', to_jsonb(p_week))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where app_settings.value is distinct from excluded.value;
  return found;
end;
$$;

revoke all on function app_digest_claim(text) from public, anon, authenticated;
grant execute on function app_digest_claim(text) to service_role;

-- (065) Storage cleanup (Settings -> Storage).
--
-- Nothing is removed until an admin turns cleanup on (app_settings.storage_cleanup.enabled).
-- What it may remove, each after a 7-day notice:
--   * the VIDEO of a recording older than N months (the row, its action items, decisions and
--     topics stay; drive_file_id becomes null and video_removed_at is set), unless kept;
--   * a large file (>= M MB) of a task closed (done / cancelled) for over N months; the file's
--     name and size stay on the task as a "removed" line (task_removed_files).
-- Without notice: failed recordings after 7 days, files on the Drive no row knows about
-- (monthly, 7+ days old, written by the panel), quiet-task markers of closed tasks.

-- Recordings: "Keep" (never removed), when the 7-day notice went out, when the video was removed.
alter table meeting_recordings add column if not exists keep boolean not null default false;
alter table meeting_recordings add column if not exists cleanup_warned_at timestamptz;
alter table meeting_recordings add column if not exists video_removed_at timestamptz;
create index if not exists meeting_recordings_cleanup_idx on meeting_recordings (created_at)
  where status = 'ready' and video_removed_at is null and keep = false;

-- Task files: when the 7-day notice went out (for the task's CURRENT closed spell — a notice older
-- than the task's status_since doesn't count, so a reopened and closed-again task is warned anew).
alter table task_attachments add column if not exists cleanup_warned_at timestamptz;
create index if not exists task_attachments_large_idx on task_attachments (size_bytes) where drive_file_id is not null;

-- What a task had: one line per removed file (the attachment row itself is deleted).
create table if not exists task_removed_files (
  attachment_id uuid primary key,
  task_id       uuid not null references tasks(id) on delete cascade,
  file_name     text not null,
  size_bytes    bigint not null default 0,
  uploaded_at   timestamptz,
  removed_at    timestamptz not null default now(),
  reason        text not null default 'cleanup'
);
create index if not exists task_removed_files_task_idx on task_removed_files (task_id, removed_at);
alter table task_removed_files enable row level security;
revoke all on table task_removed_files from anon, authenticated;
grant all on table task_removed_files to service_role;

-- Settings (off until an admin turns it on).
insert into app_settings (key, value)
values ('storage_cleanup', '{"enabled":false,"video_months":6,"file_months":12,"large_mb":50}'::jsonb)
on conflict (key) do nothing;

-- Once per key value (a day for the nightly run, a month for the Drive sweep): true for the first caller.
create or replace function storage_claim(p_key text, p_value text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  if p_key not in ('storage_cleanup_day', 'storage_sweep_month') then
    raise exception 'unknown claim %', p_key;
  end if;
  insert into app_settings (key, value) values (p_key, to_jsonb(p_value))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where app_settings.value is distinct from excluded.value;
  return found;
end;
$$;
revoke all on function storage_claim(text, text) from public, anon, authenticated;
grant execute on function storage_claim(text, text) to service_role;

-- A line from the panel (like chat_system) that also records the T-numbers it names, so the chat
-- can show their task cards (chat_messages.task_numbers). Used by the weekly digest.
create or replace function chat_system_tasks(p_chat uuid, p_body text, p_tasks int[]) returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body, task_numbers)
  values (p_chat, v_seq, 'system', left(p_body, 4000), coalesce((select array_agg(distinct x) from unnest(p_tasks[1:20]) x where x > 0), '{}'));
end $$;

revoke all on function chat_system_tasks(uuid, text, int[]) from public, anon, authenticated;
grant execute on function chat_system_tasks(uuid, text, int[]) to service_role;

-- =====================================================================
-- PANEL POSTS (066)
-- =====================================================================
-- 066: A post from the panel in a group (weekly digest, "is live") counts as unread like a person's
-- message: chat_messages.post marks it, chat_list counts it. Membership lines ("X added Y", renames)
-- stay quiet. Re-runnable.

-- A post from the panel: a system line that counts as unread, with the T-numbers it names (task cards).
create or replace function chat_post(p_chat uuid, p_body text, p_tasks int[] default '{}') returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body, task_numbers, post)
  values (p_chat, v_seq, 'system', left(p_body, 4000), coalesce((select array_agg(distinct x) from unnest((coalesce(p_tasks, '{}'))[1:20]) x where x > 0), '{}'), true);
end $$;

revoke all on function chat_post(uuid, text, int[]) from public, anon, authenticated;
grant execute on function chat_post(uuid, text, int[]) to service_role;

-- =====================================================================
-- CHAT QUICK REPLIES (059)
-- =====================================================================
-- 059: Quick replies in the chat composer. Each person's own list of short answers ("On it", "Done ✅"…),
-- saved here so it follows them across devices. One row per person; no row = the built-in defaults.
-- At most 20 replies of 200 characters (the API cleans the list too). Re-runnable.

create table if not exists chat_quick_replies (
  user_id    uuid primary key references users(id) on delete cascade,
  replies    jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  constraint chat_quick_replies_list check (jsonb_typeof(replies) = 'array' and jsonb_array_length(replies) <= 20)
);

-- Locked down like every table: only the server's role.
alter table chat_quick_replies enable row level security;
revoke all on table chat_quick_replies from anon, authenticated;
grant all on table chat_quick_replies to service_role;

-- =====================================================================
-- LOCKDOWN — RLS on every table, no policies, PostgREST grants revoked.
-- =====================================================================
alter table users            enable row level security;
alter table auth_throttle    enable row level security;
alter table app_settings     enable row level security;
alter table activity_log     enable row level security;
alter table apps             enable row level security;
alter table app_members      enable row level security;
alter table releases         enable row level security;
alter table tasks            enable row level security;
alter table task_assignees   enable row level security;
alter table task_status_log  enable row level security;
alter table task_comments    enable row level security;
alter table task_attachments enable row level security;
alter table task_general_apps enable row level security;
alter table meeting_attachments enable row level security;
alter table meetings         enable row level security;
alter table meeting_notes    enable row level security;
alter table task_targets     enable row level security;
alter table meeting_series   enable row level security;
alter table meeting_tasks    enable row level security;
alter table notifications    enable row level security;
alter table push_subscriptions enable row level security;
alter table meeting_recordings enable row level security;
alter table recording_shares   enable row level security;
alter table meeting_series_members enable row level security;
alter table meeting_members enable row level security;
alter table recording_transcripts enable row level security;
alter table user_sessions      enable row level security;
alter table app_errors         enable row level security;
-- (043) The server's role writes the error log (Supabase grants it new tables by default; explicit here).
grant all on table app_errors to service_role;
grant usage, select on sequence app_errors_id_seq to service_role;

revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;
-- (026) PUBLIC holds EXECUTE on every function by default (anon inherits it): take
-- it away, and give it back only to the server's role.
revoke execute on all functions in schema public from public;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public;
alter default privileges in schema public grant execute on functions to service_role;
-- (030) The everyone-may-execute default is GLOBAL per creating role: a per-schema
-- revoke cannot remove it, so functions made by later migrations (run as postgres)
-- were still executable by anon. Revoke it for that role itself.
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres grant execute on functions to service_role;
-- (073) The one function a browser's live-channel token runs (inside the realtime policies): says only whether its own person is active.
revoke all on function ft_live_person() from public, anon;
grant execute on function ft_live_person() to authenticated, service_role;
