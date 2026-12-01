-- 045: remove the LinkedIn profile-photo feature (044) completely — no one's photo or LinkedIn
-- link is kept. Drops the stored photos, the admin-only URL, the photo version, and the
-- activity-log lines that mentioned them. Avatars are initials only, as before 044.
-- Safe to run more than once.

begin;
set local lock_timeout = '10s';

drop table if exists user_avatars;

alter table users drop constraint if exists users_linkedin_url_len;
alter table users drop column if exists linkedin_url;
alter table users drop column if exists avatar_v;

delete from activity_log
 where action = 'user.update'
   and (summary like 'Set the profile photo of % from LinkedIn' or summary like 'Removed the profile photo of %');

commit;
