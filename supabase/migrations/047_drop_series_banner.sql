-- 047: series banners removed (046 is undone). Drops its four columns.
-- The banner image files themselves are on the Shared Drive ("Series banners" folder);
-- they are not touched by this migration.
-- Re-runnable.

alter table meeting_series drop column if exists banner_file_id;
alter table meeting_series drop column if exists banner_mime;
alter table meeting_series drop column if exists banner_size;
alter table meeting_series drop column if exists banner_at;
