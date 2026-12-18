-- 069: standups, store reviews, crash / ANR rates, client share links, and a once-a-day job claim. Re-runnable.
--
-- job_claim(key, value): a cron job runs once per period (a day, a week). The claim is one atomic upsert on
-- app_settings (key = the job, value = the period, e.g. '2026-12-18'); two overlapping cron runs can't both win.
create or replace function job_claim(p_key text, p_value text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into app_settings (key, value) values (p_key, to_jsonb(p_value))
  on conflict (key) do update set value = excluded.value, updated_at = now()
    where app_settings.value is distinct from excluded.value;
  return found;
end;
$$;
revoke all on function job_claim(text, text) from public, anon, authenticated;
grant execute on function job_claim(text, text) to service_role;

-- Standup without a meeting: each person's answer for a day (what today, anything blocking, what got done).
create table if not exists standups (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references users(id) on delete cascade,
  day            date not null,
  today_task_ids uuid[] not null default '{}',
  today_note     text,
  done_task_ids  uuid[] not null default '{}',
  done_note      text,
  blocker        text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, day)
);
create index if not exists standups_day_idx on standups (day);
alter table standups enable row level security;
revoke all on table standups from anon, authenticated;
grant all on table standups to service_role;

-- Store reviews, read from Google Play (Play Console access) and the App Store (public feed). `topic` is a
-- short label the AI gives each review once ("Login crash", "Too many ads"), so complaints can be grouped.
create table if not exists store_reviews (
  id          uuid primary key default gen_random_uuid(),
  app_id      uuid not null references apps(id) on delete cascade,
  platform    text not null check (platform in ('android','ios')),
  review_id   text not null,
  author      text,
  rating      int check (rating between 1 and 5),
  title       text,
  body        text,
  version     text,
  reviewed_at timestamptz,
  topic       text,
  created_at  timestamptz not null default now(),
  unique (app_id, platform, review_id)
);
create index if not exists store_reviews_app_idx on store_reviews (app_id, platform, reviewed_at desc);
create index if not exists store_reviews_untopiced_idx on store_reviews (created_at) where topic is null;
alter table store_reviews enable row level security;
revoke all on table store_reviews from anon, authenticated;
grant all on table store_reviews to service_role;

-- Crash and ANR rates per Android version and day (Play Console's Android vitals).
create table if not exists app_vitals (
  app_id       uuid not null references apps(id) on delete cascade,
  platform     text not null default 'android' check (platform in ('android','ios')),
  version_code text not null,
  day          date not null,
  crash_rate   numeric,
  anr_rate     numeric,
  users        int,
  fetched_at   timestamptz not null default now(),
  primary key (app_id, platform, version_code, day)
);
alter table app_vitals enable row level security;
revoke all on table app_vitals from anon, authenticated;
grant all on table app_vitals to service_role;
-- A version whose crash or ANR rate went above the previous one is announced once.
alter table releases add column if not exists vitals_alerted_at timestamptz;

-- Client / stakeholder view: a read-only link per app (no sign-in). Only the token's hash is kept.
create table if not exists share_links (
  id             uuid primary key default gen_random_uuid(),
  app_id         uuid not null references apps(id) on delete cascade,
  token_hash     text not null unique,
  label          text,
  created_by     uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  revoked_at     timestamptz,
  last_viewed_at timestamptz,
  views          int not null default 0
);
create index if not exists share_links_app_idx on share_links (app_id, created_at desc);
alter table share_links enable row level security;
revoke all on table share_links from anon, authenticated;
grant all on table share_links to service_role;
