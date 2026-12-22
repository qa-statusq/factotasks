-- 071: Public clips of a recording. An admin picks a part (up to 5 minutes); it is saved as its OWN small
-- file, so whoever has the link can never reach the rest of the meeting. Only a hash of the link's token is
-- stored. Turning a link off (or its end day) also deletes the file. Re-runnable.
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
