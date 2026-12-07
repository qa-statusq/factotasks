-- 050: chat Phase 2 — threads ("also send to the chat"), edit / delete, reactions, pinned messages,
-- search (any script: plain substring match per word), jump to a message, last seen. Re-runnable.

alter table chat_messages add column if not exists also_in_chat boolean not null default false;
alter table chat_messages add column if not exists pinned_at timestamptz;
alter table chat_messages add column if not exists pinned_by uuid references users(id) on delete set null;
create index if not exists chat_messages_pinned_idx on chat_messages (chat_id) where pinned_at is not null;
alter table users add column if not exists last_seen_at timestamptz;

-- One message as the app reads it. Thread roots carry up to 3 repliers (newest first) for the avatars.
create or replace function chat_msg_json(m chat_messages) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'chat_id', m.chat_id, 'seq', m.seq, 'sender_id', m.sender_id, 'kind', m.kind,
    'body', case when m.deleted_at is null then m.body else '' end,
    'parent_id', m.parent_id, 'also_in_chat', m.also_in_chat, 'reply_count', m.reply_count, 'last_reply_at', m.last_reply_at,
    'repliers', case when m.reply_count > 0 then coalesce((
      select jsonb_agg(s.sender_id order by s.last desc) from (
        select r.sender_id, max(r.seq) as last from chat_messages r
        where r.parent_id = m.id and r.sender_id is not null and r.deleted_at is null
        group by r.sender_id order by max(r.seq) desc limit 3) s), '[]'::jsonb) else '[]'::jsonb end,
    'mentions', to_jsonb(m.mentions), 'task_numbers', to_jsonb(m.task_numbers), 'client_id', m.client_id,
    'edited_at', m.edited_at, 'deleted_at', m.deleted_at, 'created_at', m.created_at,
    'pinned_at', m.pinned_at, 'pinned_by', m.pinned_by,
    'attachments', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'mime', a.mime, 'size_bytes', a.size_bytes, 'width', a.width, 'height', a.height) order by a.created_at, a.id)
      from chat_attachments a where a.message_id = m.id), '[]'::jsonb) end,
    'reactions', case when m.deleted_at is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('emoji', r.emoji, 'user_ids', to_jsonb(r.users)) order by r.first)
      from (select emoji, array_agg(user_id order by created_at) as users, min(created_at) as first from chat_reactions where message_id = m.id group by emoji) r), '[]'::jsonb) end
  )
$$;

-- Send (adds p_also: a thread reply also shown in the chat). The old 8-argument form goes first, so a call
-- by name always finds exactly one function.
drop function if exists chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[]);
create or replace function chat_send(p_chat uuid, p_sender uuid, p_body text, p_parent uuid, p_client uuid, p_mentions uuid[], p_tasks int[], p_files uuid[], p_also boolean default false)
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
  if p_parent is not null and not exists (select 1 from chat_messages where id = p_parent and chat_id = p_chat and parent_id is null and kind = 'text' and deleted_at is null) then
    raise exception 'That message is gone' using errcode = 'P0012';
  end if;
  begin
    update chats set last_seq = last_seq + 1, last_message_at = now() where id = p_chat returning last_seq into v_seq;
    insert into chat_messages (chat_id, seq, sender_id, body, parent_id, also_in_chat, mentions, task_numbers, client_id)
    values (p_chat, v_seq, p_sender, coalesce(p_body, ''), p_parent, p_parent is not null and coalesce(p_also, false),
            coalesce(p_mentions, '{}'), coalesce(p_tasks, '{}'), p_client)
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
  -- A reply only in its thread leaves the chat's read mark alone (the chat may still have unread messages).
  if p_parent is null or v_msg.also_in_chat then
    update chat_members set last_read_seq = greatest(last_read_seq, v_seq) where chat_id = p_chat and user_id = p_sender;
  end if;
  update chat_members set hidden_at = null where chat_id = p_chat and hidden_at is not null;
  return jsonb_build_object('message', chat_msg_json(v_msg), 'duplicate', false);
end $$;

-- The chat's own list: top-level messages and thread replies also sent to the chat.
create or replace function chat_messages_page(p_chat uuid, p_before bigint, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  with picked as (
    select m.* from chat_messages m
    where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat)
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

-- Around one message (search result, pinned message): up to p_half on each side, with "more" flags both ways.
create or replace function chat_messages_around(p_chat uuid, p_seq bigint, p_half int)
returns jsonb language sql stable as $$
  with h as (select least(greatest(coalesce(p_half, 25), 1), 100) as n),
  older as (
    select m.* from chat_messages m where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat) and m.seq < p_seq
    order by m.seq desc limit (select n from h) + 1
  ), newer as (
    select m.* from chat_messages m where m.chat_id = p_chat and (m.parent_id is null or m.also_in_chat) and m.seq >= p_seq
    order by m.seq limit (select n from h) + 1
  ), page as (
    (select * from older order by seq desc limit (select n from h))
    union all
    (select * from newer order by seq limit (select n from h))
  )
  select jsonb_build_object(
    'messages', coalesce((select jsonb_agg(chat_msg_json(p) order by p.seq) from page p), '[]'::jsonb),
    'has_more', (select count(*) from older) > (select n from h),
    'has_newer', (select count(*) from newer) > (select n from h),
    'last_seq', (select last_seq from chats where id = p_chat)
  )
$$;

-- A thread: its root and replies, oldest first (?after for what came since).
create or replace function chat_thread_page(p_chat uuid, p_root uuid, p_after bigint, p_limit int)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'root', (select chat_msg_json(r) from chat_messages r where r.id = p_root and r.chat_id = p_chat and r.parent_id is null),
    'replies', coalesce((select jsonb_agg(chat_msg_json(x) order by x.seq) from (
      select m.* from chat_messages m where m.parent_id = p_root and m.chat_id = p_chat and (p_after is null or m.seq > p_after)
      order by m.seq limit least(greatest(coalesce(p_limit, 200), 1), 500)) x), '[]'::jsonb)
  )
$$;

-- Unread counts and the list's last message include thread replies also sent to the chat.
create or replace function chat_list(p_user uuid) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.pinned_at desc nulls last, x.sort_at desc), '[]'::jsonb) from (
    select c.id, c.kind, c.app_id,
      case when c.kind = 'app' then a.name else c.title end as title,
      coalesce(a.color, c.color) as color, a.icon_url,
      c.last_seq, c.last_message_at, coalesce(c.last_message_at, c.created_at) as sort_at, c.archived_at,
      m.role, m.last_read_seq, m.notify, m.muted_until, m.pinned_at,
      (select count(*) from (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and (u.parent_id is null or u.also_in_chat)
        and u.kind = 'text' and u.sender_id is distinct from p_user and u.deleted_at is null limit 99) z) as unread,
      exists (select 1 from chat_messages u where u.chat_id = c.id and u.seq > m.last_read_seq and p_user = any(u.mentions) and u.deleted_at is null) as mentioned,
      (select count(*) from chat_members cm where cm.chat_id = c.id) as member_count,
      case when c.kind = 'dm' then (
        select jsonb_build_object('id', uu.id, 'first_name', uu.first_name, 'last_name', uu.last_name, 'color', uu.color, 'is_active', uu.is_active, 'title', uu.title, 'last_seen_at', uu.last_seen_at)
        from chat_members o join users uu on uu.id = o.user_id
        where o.chat_id = c.id order by (o.user_id = p_user), o.joined_at limit 1) end as other,
      (select jsonb_build_object('body', left(lm.body, 160), 'sender_id', lm.sender_id, 'kind', lm.kind, 'deleted', lm.deleted_at is not null,
          'files', (select count(*) from chat_attachments fa where fa.message_id = lm.id), 'created_at', lm.created_at)
        from chat_messages lm where lm.chat_id = c.id and (lm.parent_id is null or lm.also_in_chat) order by lm.seq desc limit 1) as last_message
    from chat_members m
    join chats c on c.id = m.chat_id
    left join apps a on a.id = c.app_id
    where m.user_id = p_user and m.hidden_at is null
  ) x
$$;

-- Edit your own message within 24 hours. Raises P0013 (not yours / too old / gone).
create or replace function chat_edit(p_msg uuid, p_user uuid, p_body text, p_mentions uuid[], p_tasks int[])
returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.sender_id is distinct from p_user or v.kind <> 'text' or v.deleted_at is not null then
    raise exception 'You can only edit your own messages' using errcode = 'P0013';
  end if;
  if v.created_at < now() - interval '24 hours' then
    raise exception 'Messages can be edited for 24 hours' using errcode = 'P0013';
  end if;
  if exists (select 1 from chats where id = v.chat_id and archived_at is not null) then
    raise exception 'This chat is read-only' using errcode = 'P0011';
  end if;
  if coalesce(trim(p_body), '') = '' and not exists (select 1 from chat_attachments where message_id = v.id) then
    raise exception 'Write a message first' using errcode = 'P0013';
  end if;
  if v.body = coalesce(p_body, '') then return chat_msg_json(v); end if;
  update chat_messages set body = left(coalesce(p_body, ''), 4000), mentions = coalesce(p_mentions, '{}'),
    task_numbers = coalesce(p_tasks, '{}'), edited_at = now()
  where id = v.id returning * into v;
  return chat_msg_json(v);
end $$;

-- Delete your own message: text, files, reactions and pin go; "Message deleted" stays in place (a thread
-- root keeps its replies). Returns the message and the stored files to remove.
create or replace function chat_delete(p_msg uuid, p_user uuid) returns jsonb language plpgsql as $$
declare v chat_messages; v_files text[];
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.sender_id is distinct from p_user or v.kind <> 'text' then
    raise exception 'You can only delete your own messages' using errcode = 'P0013';
  end if;
  if v.deleted_at is not null then return jsonb_build_object('message', chat_msg_json(v), 'files', '[]'::jsonb); end if;
  with gone as (delete from chat_attachments where message_id = v.id returning drive_file_id, preview_file_id)
  select coalesce(array_agg(f) filter (where f is not null), '{}') into v_files from gone, unnest(array[drive_file_id, preview_file_id]) f;
  delete from chat_reactions where message_id = v.id;
  update chat_messages set body = '', mentions = '{}', task_numbers = '{}', deleted_at = now(), pinned_at = null, pinned_by = null
  where id = v.id returning * into v;
  if v.parent_id is not null then
    update chat_messages set reply_count = greatest(reply_count - 1, 0) where id = v.parent_id;
  end if;
  return jsonb_build_object('message', chat_msg_json(v), 'files', to_jsonb(v_files));
end $$;

-- Add or take back one reaction. At most 20 different emoji on a message. P0010 not in the chat.
create or replace function chat_react(p_msg uuid, p_user uuid, p_emoji text) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if exists (select 1 from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji) then
    delete from chat_reactions where message_id = p_msg and user_id = p_user and emoji = p_emoji;
  elsif (select count(distinct emoji) from chat_reactions where message_id = p_msg and emoji <> p_emoji) < 20 then
    insert into chat_reactions (message_id, user_id, emoji) values (p_msg, p_user, left(p_emoji, 16)) on conflict do nothing;
  end if;
  return chat_msg_json(v);
end $$;

-- Pin / unpin a message for the whole chat (any member; up to 50 pinned per chat).
create or replace function chat_pin(p_msg uuid, p_user uuid, p_on boolean) returns jsonb language plpgsql as $$
declare v chat_messages;
begin
  select * into v from chat_messages where id = p_msg for update;
  if not found or v.deleted_at is not null or v.kind <> 'text'
     or not exists (select 1 from chat_members where chat_id = v.chat_id and user_id = p_user) then
    raise exception 'Not in this chat' using errcode = 'P0010';
  end if;
  if p_on and v.pinned_at is null and (select count(*) from chat_messages where chat_id = v.chat_id and pinned_at is not null) >= 50 then
    raise exception 'Up to 50 pinned messages per chat' using errcode = 'P0013';
  end if;
  update chat_messages set pinned_at = case when p_on then coalesce(pinned_at, now()) end, pinned_by = case when p_on then coalesce(pinned_by, p_user) end
  where id = v.id returning * into v;
  return chat_msg_json(v);
end $$;

-- One message by id, as the app reads it (after a change, for the live update).
create or replace function chat_message_get(p_msg uuid) returns jsonb language sql stable as $$
  select chat_msg_json(m) from chat_messages m where m.id = p_msg
$$;

-- Search the person's chats (or one chat): every word must appear (any script — Gujarati too), newest first.
create or replace function chat_search(p_user uuid, p_q text, p_chat uuid, p_limit int) returns jsonb language sql stable as $$
  with words as (
    select replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') as w
    from unnest((regexp_split_to_array(left(trim(coalesce(p_q, '')), 200), '\s+'))[1:6]) w where w <> ''
  ), hits as (
    select m.* from chat_messages m
    join chat_members cm on cm.chat_id = m.chat_id and cm.user_id = p_user
    where (p_chat is null or m.chat_id = p_chat) and m.kind = 'text' and m.deleted_at is null
      and exists (select 1 from words)
      and not exists (select 1 from words where m.body not ilike '%' || words.w || '%')
    order by m.created_at desc
    limit least(greatest(coalesce(p_limit, 30), 1), 50)
  )
  select coalesce(jsonb_agg(chat_msg_json(h) order by h.created_at desc), '[]'::jsonb) from hits h
$$;

revoke execute on function chat_msg_json(chat_messages),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean), chat_messages_page(uuid, bigint, bigint, int),
  chat_messages_around(uuid, bigint, int), chat_thread_page(uuid, uuid, bigint, int), chat_list(uuid),
  chat_edit(uuid, uuid, text, uuid[], int[]), chat_delete(uuid, uuid), chat_react(uuid, uuid, text),
  chat_pin(uuid, uuid, boolean), chat_search(uuid, text, uuid, int), chat_message_get(uuid) from public, anon, authenticated;
grant execute on function chat_msg_json(chat_messages),
  chat_send(uuid, uuid, text, uuid, uuid, uuid[], int[], uuid[], boolean), chat_messages_page(uuid, bigint, bigint, int),
  chat_messages_around(uuid, bigint, int), chat_thread_page(uuid, uuid, bigint, int), chat_list(uuid),
  chat_edit(uuid, uuid, text, uuid[], int[]), chat_delete(uuid, uuid), chat_react(uuid, uuid, text),
  chat_pin(uuid, uuid, boolean), chat_search(uuid, text, uuid, int), chat_message_get(uuid) to service_role;
