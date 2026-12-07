-- 049: Chat — private one-to-one chats, groups anyone can create, one group per app.
--   chats            a conversation: dm (two people, unique pair) | group | app (one per app, members = app members)
--   chat_members     who is in it, their role, how far they have read, mute / notify / pin
--   chat_messages    numbered per chat (seq 1, 2, 3… — the order and the "nothing missed" check)
--   chat_attachments files of a message (uploaded first, linked when the message is sent)
--   chat_reactions   emoji reactions (phase 2)
--   chat_viewing     which chat a person has open right now (no push for it)
-- Messages older than 90 days are deleted every night (chat_trim). Private: only members ever read a chat.
-- Re-runnable.

create table if not exists chats (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('dm','group','app')),
  title           text check (title is null or char_length(title) <= 80),
  app_id          uuid unique references apps(id) on delete cascade,
  dm_key          text unique,
  color           text not null default '#57534e',
  created_by      uuid references users(id) on delete set null,
  created_at      timestamptz not null default now(),
  last_seq        bigint not null default 0,
  last_message_at timestamptz,
  archived_at     timestamptz,
  constraint chats_shape_chk check (
    (kind = 'dm') = (dm_key is not null) and (kind = 'app') = (app_id is not null) and (kind <> 'group' or title is not null)
  )
);

create table if not exists chat_members (
  chat_id       uuid not null references chats(id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  role          text not null default 'member' check (role in ('owner','admin','member')),
  joined_at     timestamptz not null default now(),
  last_read_seq bigint not null default 0,
  notify        text not null default 'all' check (notify in ('all','mentions','none')),
  muted_until   timestamptz,
  pinned_at     timestamptz,
  hidden_at     timestamptz,
  primary key (chat_id, user_id)
);
create index if not exists chat_members_user_idx on chat_members (user_id);

create table if not exists chat_messages (
  id            uuid primary key default gen_random_uuid(),
  chat_id       uuid not null references chats(id) on delete cascade,
  seq           bigint not null,
  sender_id     uuid references users(id) on delete set null,
  kind          text not null default 'text' check (kind in ('text','system')),
  body          text not null default '' check (char_length(body) <= 4000),
  parent_id     uuid references chat_messages(id) on delete cascade,
  reply_count   int not null default 0,
  last_reply_at timestamptz,
  mentions      uuid[] not null default '{}',
  task_numbers  int[] not null default '{}',
  client_id     uuid,
  edited_at     timestamptz,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (chat_id, seq)
);
create unique index if not exists chat_messages_client_idx on chat_messages (sender_id, client_id) where client_id is not null;
create index if not exists chat_messages_parent_idx on chat_messages (parent_id, seq) where parent_id is not null;
create index if not exists chat_messages_created_idx on chat_messages (created_at);

create table if not exists chat_attachments (
  id            uuid primary key default gen_random_uuid(),
  chat_id       uuid not null references chats(id) on delete cascade,
  message_id    uuid references chat_messages(id) on delete cascade,
  uploaded_by   uuid references users(id) on delete set null,
  file_name     text not null,
  mime          text not null,
  size_bytes    bigint not null,
  width         int,
  height        int,
  drive_file_id text,
  preview_file_id text,
  created_at    timestamptz not null default now()
);
alter table chat_attachments add column if not exists preview_file_id text;
create index if not exists chat_attachments_message_idx on chat_attachments (message_id);
create index if not exists chat_attachments_chat_idx on chat_attachments (chat_id, created_at);

create table if not exists chat_reactions (
  message_id uuid not null references chat_messages(id) on delete cascade,
  user_id    uuid not null references users(id) on delete cascade,
  emoji      text not null check (char_length(emoji) <= 16),
  created_at timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table if not exists chat_viewing (
  user_id uuid not null references users(id) on delete cascade,
  chat_id uuid not null references chats(id) on delete cascade,
  until   timestamptz not null,
  primary key (user_id, chat_id)
);

alter table chats            enable row level security;
alter table chat_members     enable row level security;
alter table chat_messages    enable row level security;
alter table chat_attachments enable row level security;
alter table chat_reactions   enable row level security;
alter table chat_viewing     enable row level security;

-- A person's name as the chat shows it ("Yash Parmar", or the email's name part).
create or replace function chat_user_name(p_user uuid) returns text language sql stable as $$
  select coalesce(nullif(trim(concat_ws(' ', first_name, last_name)), ''), split_part(email, '@', 1), 'Someone')
  from users where id = p_user
$$;

-- One message as the app reads it: files and reactions inside; a deleted message keeps no text or files.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb)
  )
$$;

-- A line the chat itself writes ("Riya added Yash"): numbered like any message.
create or replace function chat_system(p_chat uuid, p_body text) returns void language plpgsql as $$
declare v_seq bigint;
begin
  update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
  if v_seq is null then return; end if;
  insert into chat_messages (chat_id, seq, kind, body) values (p_chat, v_seq, 'system', left(p_body, 4000));
end $$;

-- Send: the next number, the message, its files, the thread count — all at once. The same client_id again
-- (a retry after a lost answer) returns the stored message instead of a second one.
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[])
returns jsonb language plpgsql as $$
declare v_seq bigint; v_msg chat_messages;
begin
  if p_client is not null then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    if found then return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true); end if;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and user_id = p_sender) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chats where id = p_chat and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text') then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, mentions, task_numbers, client_id)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client)
    returning * into v_msg;
  exception when unique_violation then
    select * into v_msg from chat_messages where sender_id = p_sender and client_id = p_client;
    return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', true);
  end;
  if coalesce(array_length(p_files, 1), 0) > 0 then
    update chat_attachments set message_id = v_msg.id
    where id = any(p_files) and chat_id = p_chat and uploaded_by = p_sender and message_id is null;
  end if;
  if p_parent is not null then
    update chat_messages set reply_count = reply_count + 1, last_reply_at = now() where id = p_parent;
  end if;
  update chat_members set last_read_seq = greatest(last_read_seq, v_seq) where chat_id = p_chat and user_id = p_sender;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

-- A page of a chat's messages (top level; replies live in their thread), oldest first.
create or replace function chat_messages_page(p_chat uuid, p_before bigint, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  with picked as (
    select m.* from chat_messages m
    where m.chat_id = p_chat and m.parent_id is null
      and (p_before is null or m.seq < p_before)
      and (p_after is null or m.seq > p_after)
    order by case when p_after is null then -m.seq else m.seq end
    limit least(greatest(coalesce(p_limit, 50), 1), 200) + 1
  ), page as (
    select * from picked order by case when p_after is null then -seq else seq end limit least(greatest(coalesce(p_limit, 50), 1), 200)
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(chat_msg_json(p) order by p.seq) from page p), '[]'::jsonb),
    'has_more', (select count(*) from picked) > least(greatest(coalesce(p_limit, 50), 1), 200),
    'last_seq', (select last_seq from chats where id = p_chat)
  )
$$;

-- Every chat of a person, with the last message, unread count (others' messages, at most 99) and an
-- unread-mention flag. Pinned first, then the newest.
create or replace function chat_list(p_user uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.pinned_at desc nulls last, x.sort_at desc), '[]'::jsonb) from (
    select c.id, c.kind, c.app_id,
      case when c.kind = 'app' then a.name else c.title end as title,
      coalesce(a.color, c.color) as color, a.icon_url,
      c.last_seq, c.last_message_at, coalesce(c.last_message_at, c.created_at) as sort_at, c.archived_at,
      m.role, m.last_read_seq, m.notify, m.muted_until, m.pinned_at,
      (select count(*) from (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and u.parent_id is null
        and u.sender_id is distinct from p_user and u.deleted_at is null limit 99) z) as unread,
      exists (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and p_user = any(u.mentions) and u.deleted_at is null) as mentioned,
      (select count(*) from chat_members cm where cm.chat_id = c.id) as member_count,
      case when c.kind = 'dm' then (
        select jsonb_build_object('id', uu.id, 'first_name', uu.first_name, 'last_name', uu.last_name, 'color', uu.color, 'is_active', uu.is_active, 'title', uu.title)
        from chat_members o join users uu on uu.id = o.user_id
        where o.chat_id = c.id order by (o.user_id = p_user), o.joined_at limit 1) end as other,
      (select jsonb_build_object('body', left(lm.body, 160), 'sender_id', lm.sender_id, 'kind', lm.kind, 'deleted', lm.deleted_at is not null,
          'files', (select count(*) from chat_attachments fa where fa.message_id = lm.id), 'created_at', lm.created_at)
        from chat_messages lm where lm.chat_id = c.id and lm.parent_id is null order by lm.seq desc limit 1) as last_message
    from chat_members m
    join chats c on c.id = m.chat_id
    left join apps a on a.id = c.app_id
    where m.user_id = p_user and m.hidden_at is null
  ) x
$$;

-- Read up to here (only ever forward, never past the newest message).
create or replace function chat_mark_read(p_chat uuid, p_user uuid, p_seq bigint) returns bigint language sql as $$
  update chat_members set last_read_seq = greatest(last_read_seq, least(p_seq, (select last_seq from chats where id = p_chat)))
  where chat_id = p_chat and user_id = p_user
  returning last_read_seq
$$;

-- The chat of two people, made once (two people starting it at the same moment get the same one).
create or replace function chat_open_dm(p_a uuid, p_b uuid) returns uuid language plpgsql as $$
declare k text := least(p_a::text, p_b::text) || ':' || greatest(p_a::text, p_b::text); v uuid;
begin
  select id into v from chats where dm_key = k;
  if v is null then
    insert into chats (kind, dm_key, created_by) values ('dm', k, p_a) on conflict (dm_key) do nothing returning id into v;
    if v is null then select id into v from chats where dm_key = k; end if;
  end if;
  insert into chat_members (chat_id, user_id) select v, x from (select distinct unnest(array[p_a, p_b]) as x) s on conflict do nothing;
  update chat_members set hidden_at = null where chat_id = v and user_id = p_a;
  return v;
end $$;

-- A new group: the creator owns it; only active people are added (at most 200).
create or replace function chat_create_group(p_by uuid, p_title text, p_members uuid[], p_color text) returns uuid language plpgsql as $$
declare v uuid; v_names text;
begin
  insert into chats (kind, title, color, created_by) values ('group', left(trim(p_title), 80), coalesce(p_color, '#57534e'), p_by) returning id into v;
  insert into chat_members (chat_id, user_id, role) values (v, p_by, 'owner');
  insert into chat_members (chat_id, user_id)
  select v, u.id from users u where u.id = any(p_members) and u.id <> p_by and u.is_active limit 199
  on conflict do nothing;
  perform chat_system(v, chat_user_name(p_by) || ' created the group');
  return v;
end $$;

-- Add people to a group; returns who was really added.
create or replace function chat_add_members(p_chat uuid, p_by uuid, p_users uuid[]) returns uuid[] language plpgsql as $$
declare v_added uuid[];
begin
  with ins as (
    insert into chat_members (chat_id, user_id)
    select p_chat, u.id from users u
    where u.id = any(p_users) and u.is_active
      and (select count(*) from chat_members where chat_id = p_chat) < 200
    on conflict do nothing returning user_id
  ) select coalesce(array_agg(user_id), '{}') into v_added from ins;
  if array_length(v_added, 1) > 0 then
    perform chat_system(p_chat, chat_user_name(p_by) || ' added ' || (select string_agg(chat_user_name(x), ', ') from unnest(v_added) x));
  end if;
  return v_added;
end $$;

-- Someone leaves or is removed. The last owner leaving hands the group to the longest member;
-- the last person leaving deletes the group.
create or replace function chat_remove_member(p_chat uuid, p_by uuid, p_user uuid) returns void language plpgsql as $$
begin
  delete from chat_members where chat_id = p_chat and user_id = p_user;
  if not found then return; end if;
  if not exists (select 1 from chat_members where chat_id = p_chat) then
    delete from chats where id = p_chat and kind = 'group';
    return;
  end if;
  if not exists (select 1 from chat_members where chat_id = p_chat and role = 'owner') then
    update chat_members set role = 'owner'
    where (chat_id, user_id) = (select chat_id, user_id from chat_members where chat_id = p_chat order by (role = 'admin') desc, joined_at limit 1);
  end if;
  perform chat_system(p_chat, case when p_by = p_user then chat_user_name(p_user) || ' left'
    else chat_user_name(p_by) || ' removed ' || chat_user_name(p_user) end);
end $$;

-- App groups follow the apps and their members.
create or replace function chat_app_sync() returns trigger language plpgsql as $$
declare v_chat uuid;
begin
  if tg_table_name = 'apps' then
    if tg_op = 'INSERT' then
      insert into chats (kind, app_id, created_by) values ('app', new.id, new.created_by) on conflict (app_id) do nothing;
    elsif new.status is distinct from old.status then
      update chats set archived_at = case when new.status = 'archived' then now() else null end where app_id = new.id;
    end if;
    return new;
  end if;
  -- app_members
  if tg_op = 'INSERT' then
    insert into chats (kind, app_id) values ('app', new.app_id) on conflict (app_id) do nothing;
    select id into v_chat from chats where app_id = new.app_id;
    insert into chat_members (chat_id, user_id) values (v_chat, new.user_id) on conflict do nothing;
    if found then perform chat_system(v_chat, chat_user_name(new.user_id) || ' joined'); end if;
    return new;
  end if;
  select id into v_chat from chats where app_id = old.app_id;
  if v_chat is not null then
    delete from chat_members where chat_id = v_chat and user_id = old.user_id;
    if found then perform chat_system(v_chat, chat_user_name(old.user_id) || ' left'); end if;
  end if;
  return old;
end $$;

drop trigger if exists apps_chat_sync on apps;
create trigger apps_chat_sync after insert or update of status on apps for each row execute function chat_app_sync();
drop trigger if exists app_members_chat_sync on app_members;
create trigger app_members_chat_sync after insert or delete on app_members for each row execute function chat_app_sync();

-- A deactivated person leaves every group (one-to-one chats stay, read-only).
create or replace function chat_user_deactivated() returns trigger language plpgsql as $$
declare r record;
begin
  if old.is_active and not new.is_active then
    for r in select m.chat_id from chat_members m join chats c on c.id = m.chat_id where m.user_id = new.id and c.kind = 'group' loop
      perform chat_remove_member(r.chat_id, new.id, new.id);
    end loop;
  end if;
  return new;
end $$;
drop trigger if exists users_chat_deactivated on users;
create trigger users_chat_deactivated after update of is_active on users for each row execute function chat_user_deactivated();

-- Nightly: messages older than p_days go (files, reactions and replies with them), plus files picked but
-- never sent (a day old). Returns the storage ids to delete. At most p_batch messages per call.
create or replace function chat_trim(p_days int, p_batch int) returns jsonb language plpgsql as $$
declare v_files text[]; v_count int;
begin
  with old_msgs as (
    select id from chat_messages where created_at < now() - make_interval(days => p_days) order by created_at limit p_batch
  ), gone_files as (
    select unnest(array[a.drive_file_id, a.preview_file_id]) as drive_file_id from chat_attachments a
    where (a.message_id in (select id from old_msgs)
       or a.message_id in (select r.id from chat_messages r where r.parent_id in (select id from old_msgs))
       or (a.message_id is null and a.created_at < now() - interval '1 day'))
  ) select coalesce(array_agg(drive_file_id) filter (where drive_file_id is not null), '{}') into v_files from gone_files;
  delete from chat_attachments where message_id is null and created_at < now() - interval '1 day';
  with del as (
    delete from chat_messages where id in (
      select id from chat_messages where created_at < now() - make_interval(days => p_days) order by created_at limit p_batch
    ) returning 1
  ) select count(*) into v_count from del;
  delete from chat_viewing where until < now() - interval '1 hour';
  return jsonb_build_object('deleted', v_count, 'files', to_jsonb(v_files));
end $$;

-- Groups for apps made before chat existed (members without "joined" lines).
insert into chats (kind, app_id, created_by, archived_at)
select 'app', a.id, a.created_by, case when a.status = 'archived' then now() end from apps a
on conflict (app_id) do nothing;
insert into chat_members (chat_id, user_id)
select c.id, m.user_id from app_members m join chats c on c.app_id = m.app_id
on conflict do nothing;

-- Live delivery (Supabase Realtime, private channels): a signed-in person's token opens only their own
-- channel "user:<id>" and the shared online-status channel. Skipped where Realtime isn't installed.
do $$ begin
  if exists (select 1 from information_schema.tables where table_schema = 'realtime' and table_name = 'messages') then
    execute 'drop policy if exists ft_chat_read on realtime.messages';
    execute $p$create policy ft_chat_read on realtime.messages for select to authenticated
      using (realtime.topic() = 'user:' || (auth.jwt() ->> 'sub') or realtime.topic() = 'presence:team')$p$;
    execute 'drop policy if exists ft_chat_presence on realtime.messages';
    execute $p$create policy ft_chat_presence on realtime.messages for insert to authenticated
      with check (realtime.topic() = 'presence:team' and extension = 'presence')$p$;
  end if;
end $$;

-- Locked down like every table: only the server's role.
revoke all on chats, chat_members, chat_messages, chat_attachments, chat_reactions, chat_viewing from anon, authenticated;
revoke execute on function chat_user_name(uuid), chat_msg_json(chat_messages), chat_system(uuid, text),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]), chat_messages_page(uuid, bigint, bigint, int),
  chat_list(uuid), chat_mark_read(uuid, uuid, bigint), chat_open_dm(uuid, uuid), chat_create_group(uuid, text, uuid[], text),
  chat_add_members(uuid, uuid, uuid[]), chat_remove_member(uuid, uuid, uuid), chat_trim(int, int) from public, anon, authenticated;
grant execute on function chat_user_name(uuid), chat_msg_json(chat_messages), chat_system(uuid, text),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]), chat_messages_page(uuid, bigint, bigint, int),
  chat_list(uuid), chat_mark_read(uuid, uuid, bigint), chat_open_dm(uuid, uuid), chat_create_group(uuid, text, uuid[], text),
  chat_add_members(uuid, uuid, uuid[]), chat_remove_member(uuid, uuid, uuid), chat_trim(int, int) to service_role;
