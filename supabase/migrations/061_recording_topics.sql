-- 061: a recording's time index ("what was discussed when") in its own column.
--
-- The topics are written per part inside recording_transcripts.pieces while the recording is
-- listened to; once every part has them, the whole list (sorted by time) is copied here so a
-- search ("when did we discuss X") reads a few KB instead of every part's action items.
--   null = not indexed yet (older recordings are filled in by the store-check cron)
--   []   = indexed, nothing could be picked out
-- Safe to run more than once. The app works without it (it reads the parts instead).

alter table recording_transcripts add column if not exists topics jsonb;

-- The cron's backfill looks for finished recordings that still have no topic list.
create index if not exists recording_transcripts_untopiced_idx
  on recording_transcripts (updated_at)
  where status = 'done' and topics is null;
