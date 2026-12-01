-- 043: performance + robustness pass on the database layer. No feature, RPC name, signature or
-- returned JSON changes: scripts/test-schema.mjs snapshots every aggregate RPC on seeded data under
-- the previous schema and after this migration and asserts byte-identical output.
-- Safe to run more than once. Run it in the Supabase SQL editor (one transaction); the final
-- ANALYZE runs after the commit.
--
-- Indexes are plain CREATE INDEX (not CONCURRENTLY: that cannot run inside a transaction). The
-- tables are small, so each build takes milliseconds; lock_timeout makes the script give up
-- instead of queueing behind a long-running query (just run it again).

begin;
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------
-- New table: application error log (written by the server and the browser via the API).
-- ---------------------------------------------------------------------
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
alter table app_errors enable row level security;
revoke all on table app_errors from anon, authenticated;
revoke all on sequence app_errors_id_seq from anon, authenticated;
grant all on table app_errors to service_role;
grant usage, select on sequence app_errors_id_seq to service_role;

-- ---------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------
-- Inbox: user_id = ? order by created_at desc, id desc (keyset). Replaces notifications_user_idx,
-- which is a prefix of it.
create index if not exists notifications_user_created_idx on notifications (user_id, created_at desc, id desc);
drop index if exists notifications_user_idx;
-- Daily trim: delete where created_at < cutoff.
create index if not exists notifications_created_idx on notifications (created_at);
-- Daily job "already reminded today" (kind = 'task.due' and created_at >= day start) and the
-- schedule / store-check de-dupe counts (kind = ? and message = ?).
create index if not exists notifications_kind_created_idx on notifications (kind, created_at);
-- ON DELETE CASCADE from tasks (and mark-read by task) — notifications.task_id had no index.
create index if not exists notifications_task_idx on notifications (task_id) where task_id is not null;
-- Daily trim of sign-in records: delete where created_at < cutoff.
create index if not exists user_sessions_created_idx on user_sessions (created_at);
-- Task list sort=due: order by due_date asc nulls last, number desc.
create index if not exists tasks_due_number_idx on tasks (due_date, number desc);
-- Redundant: a prefix of tasks_created_id_idx (created_at desc, id desc).
drop index if exists tasks_created_idx;
-- Releases list / history: order by created_at desc limit N (all apps).
create index if not exists releases_created_idx on releases (created_at desc);
-- Transcript runner: status = 'running' and updated_at < ? order by updated_at.
create index if not exists recording_transcripts_running_idx on recording_transcripts (updated_at) where status = 'running';

-- ---------------------------------------------------------------------
-- Constraints the app already guarantees. Added NOT VALID (new rows are checked at once) and
-- then validated; a legacy row that breaks one leaves it unvalidated with a NOTICE instead of
-- failing the migration.
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- Helpers: no SET clause (they read no tables, only pg_catalog functions), so a call is no longer
-- wrapped in a per-call search_path save/restore and the planner may inline them; the clock
-- helpers were evaluated once per ROW in several packs.
-- ---------------------------------------------------------------------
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

create or replace function priority_rank(p text)
returns int
language sql
immutable
parallel safe
as $$
  select case p when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end;
$$;

-- STABLE (not IMMUTABLE): concat_ws is stable, and an honest label lets the planner inline it.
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

-- ---------------------------------------------------------------------
-- Trigger: rewrite tasks.assignee_ids only where the list really changes (as 039 did for app_ids) —
-- a no-op statement no longer touches updated_at nor moves the change counter.
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- task_card: one pass over the task's targets builds `targets` AND `release_progress` (it was two
-- scans plus one release lookup per target). Called for every card on every list.
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- dashboard_pack: the clock read once (it ran per row), each counter group in ONE pass, `vis`
-- keeps only the columns it needs (it copied every full task row, descriptions included), cards
-- are built from the few rows actually shown, and the members' release filter reuses `va`
-- (visible_app_ids ran per release row).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- apps_overview: the clock read once (ist_today / ist_week_start ran per task × app row).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- team_overview: workload per person in ONE grouped pass (it was four correlated counts per
-- person, each re-reading the clock per row).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- meeting_pack: per-person and per-app figures in one grouped pass over the agenda (they were
-- five scans of pending/done per person and three per app).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- analytics_pack: the clock read once (ist_today ran per open-task row, per app and per person),
-- members' app filter reuses `va` (visible_app_ids ran per release / app row), and the per-app
-- and per-person figures — periods included — come from one grouped pass each (they were a scan
-- of done / created / open per app, per person and per period).
-- ---------------------------------------------------------------------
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

commit;

-- Fresh planner statistics for the new indexes (outside the transaction; harmless to repeat).
analyze;
