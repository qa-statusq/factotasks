-- 065: Storage cleanup (Settings -> Storage). Re-runnable.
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
