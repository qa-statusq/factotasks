-- 044: profile photos from LinkedIn (admin-managed).
-- An admin enters a teammate's LinkedIn profile URL on the Team page; the server reads the public
-- profile photo once and stores its own copy here, so the photo keeps working when LinkedIn's link
-- changes and no browser ever loads anything from LinkedIn.
--   users.linkedin_url  admin-only: never sent to members (not even to the person themselves).
--   users.avatar_v      photo version (ms timestamp) for cache-busting; null = no photo -> initials.
-- Safe to run more than once.

begin;
set local lock_timeout = '10s';

alter table users add column if not exists linkedin_url text;
alter table users add column if not exists avatar_v bigint;
do $$ begin
  alter table users add constraint users_linkedin_url_len check (linkedin_url is null or char_length(linkedin_url) <= 500);
exception when duplicate_object then null; end $$;

create table if not exists user_avatars (
  user_id    uuid primary key references users(id) on delete cascade,
  bytes      bytea not null check (octet_length(bytes) between 1 and 1048576),
  mime       text not null check (mime in ('image/jpeg', 'image/png', 'image/webp')),
  updated_at timestamptz not null default now()
);

alter table user_avatars enable row level security;
revoke all on table user_avatars from anon, authenticated;
grant all on table user_avatars to service_role;

commit;
