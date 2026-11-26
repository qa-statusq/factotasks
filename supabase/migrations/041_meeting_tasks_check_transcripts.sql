-- 041: Tasks given in a meeting (checked off by an admin), the MOM mail, and recording transcripts.
-- Safe to run more than once.

-- The meeting a task was GIVEN in: set when someone adds, after the meeting, a task they wrote
-- down during it. Purely a label for the admin's "did everyone add their tasks?" check —
-- it changes no visibility and no meeting window.
alter table tasks add column if not exists origin_meeting_id uuid references meetings(id) on delete set null;
create index if not exists tasks_origin_meeting_idx on tasks (origin_meeting_id) where origin_meeting_id is not null;

-- The admin marks the list checked once every task is in; the list then stays out of the way.
alter table meetings add column if not exists tasks_checked_at timestamptz;
alter table meetings add column if not exists tasks_checked_by uuid references users(id) on delete set null;
-- The last MOM mail made for the meeting (subject, settings, and the AI-shortened line per task,
-- kept with a hash of the task text so an unchanged task is never sent to the AI twice).
alter table meetings add column if not exists mom jsonb;
-- Who besides admins may edit and finalize a meeting's MOM draft (making it and unfinalizing stay
-- with admins): per series, and per one-time meeting (series_id null). Must be people of the meeting.
alter table meeting_series add column if not exists mom_editor_ids uuid[] not null default '{}';
alter table meetings add column if not exists mom_editor_ids uuid[] not null default '{}';

-- (041) A recording's transcript, made piece by piece (each piece a few minutes of audio), then a
-- summary and the action items said in the meeting.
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
drop trigger if exists recording_transcripts_touch on recording_transcripts;
create trigger recording_transcripts_touch before update on recording_transcripts for each row execute function touch_updated_at();
drop trigger if exists recording_transcripts_rev on recording_transcripts;
create trigger recording_transcripts_rev after insert or update or delete on recording_transcripts for each statement execute function bump_rev();
alter table recording_transcripts enable row level security;
revoke all on recording_transcripts from anon, authenticated;
