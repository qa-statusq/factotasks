-- 059: Quick replies in the chat composer. Each person's own list of short answers ("On it", "Done ✅"…),
-- saved here so it follows them across devices. One row per person; no row = the built-in defaults.
-- At most 20 replies of 200 characters (the API cleans the list too). Re-runnable.

create table if not exists chat_quick_replies (
  user_id    uuid primary key references users(id) on delete cascade,
  replies    jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  constraint chat_quick_replies_list check (jsonb_typeof(replies) = 'array' and jsonb_array_length(replies) <= 20)
);

-- Locked down like every table: only the server's role.
alter table chat_quick_replies enable row level security;
revoke all on table chat_quick_replies from anon, authenticated;
grant all on table chat_quick_replies to service_role;
