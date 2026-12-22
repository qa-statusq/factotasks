-- 072: Public links for a WHOLE recording. Such a link plays the recording's own video, so it keeps no file
-- of its own: turning it off can never delete the recording (the check below makes sure of it). Re-runnable.
alter table recording_clips add column if not exists whole boolean not null default false;
alter table recording_clips drop constraint if exists recording_clips_whole_file;
alter table recording_clips add constraint recording_clips_whole_file check (not whole or drive_file_id is null);
