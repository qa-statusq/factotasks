-- 046: a banner image per meeting series.
-- The picture shown across the top of the series' meeting cards. It is kept on
-- the team's Shared Drive ("Series banners" folder) and served through the panel;
-- banner_at is its version (it changes on every upload, so browsers cache it for good).
-- Without a banner the panel draws its own default banner with the meeting's name.
-- Re-runnable.

alter table meeting_series add column if not exists banner_file_id text;
alter table meeting_series add column if not exists banner_mime    text;
alter table meeting_series add column if not exists banner_size    bigint;
alter table meeting_series add column if not exists banner_at      timestamptz;
