-- 063: Zoho task IDs on tasks (optional, several per task; e.g. FH-T245) and the "AI summary" flag on a
-- version's "What's new" notes. Re-runnable.

alter table tasks add column if not exists zoho_ids text[] not null default '{}';
do $$ begin
  alter table tasks add constraint tasks_zoho_ids_max check (cardinality(zoho_ids) <= 10);
exception when duplicate_object then null; end $$;
-- "FH-T245" in search / Ask finds its task.
create index if not exists tasks_zoho_ids_gin on tasks using gin (zoho_ids);

-- The version's "What's new" was written by the AI and nobody edited it since.
alter table releases add column if not exists store_notes_ai boolean not null default false;

-- Every list, the task page and Ask read tasks through task_card: it now carries zoho_ids.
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
