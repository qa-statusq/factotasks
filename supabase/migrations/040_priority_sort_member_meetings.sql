-- 040: Sort by priority across pages; member meeting / recording lists worked out in SQL.
-- Safe to run more than once.

-- Priority as a sortable number (urgent 0 … low 3): the task list orders by it IN SQL, so
-- "sort by priority" is right across pages, not just within the loaded one.
alter table tasks add column if not exists priority_order smallint generated always as (case priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end) stored;
create index if not exists tasks_priority_order_idx on tasks (priority_order, due_date, number desc);

-- The meetings a member may open — those of their series, and the one-time meetings they were
-- added to — worked out IN the database, so the request never carries a growing id list.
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

-- The recordings of those meetings.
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

revoke execute on function member_meetings(uuid) from public, anon, authenticated;
revoke execute on function member_recordings(uuid) from public, anon, authenticated;
grant execute on function member_meetings(uuid) to service_role;
grant execute on function member_recordings(uuid) to service_role;
